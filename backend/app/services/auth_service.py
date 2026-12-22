"""Auth service — login, token generation, initial admin bootstrap."""

from datetime import datetime, timedelta, timezone
import logging
import secrets
import string

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import settings
from app.core.security import (
    create_access_token,
    hash_password,
    hash_refresh_token,
    new_refresh_token,
    refresh_token_expiry,
    verify_password,
)
from app.models import RefreshToken, User
from app.schemas.auth import LoginRequest, TokenResponse, UserOut

logger = logging.getLogger("naspilot.auth")


def _generate_password(length: int = 16) -> str:
    """Generate a secure random password."""
    alphabet = string.ascii_letters + string.digits + "!@#$%^&*"
    return "".join(secrets.choice(alphabet) for _ in range(length))


async def _issue_refresh_token(
    db: AsyncSession, user_id: int, *, device: str | None = None
) -> tuple[str, RefreshToken]:
    """Create and persist a refresh token, returning the raw value once."""
    raw, hashed = new_refresh_token()
    row = RefreshToken(
        user_id=user_id,
        token_hash=hashed,
        expires_at=refresh_token_expiry(),
        device=(device or "")[:128] or None,
    )
    db.add(row)
    return raw, row


def _as_token_response(user: User, raw_refresh: str) -> TokenResponse:
    return TokenResponse(
        access_token=create_access_token(
            user.id, {"username": user.username, "admin": user.is_admin}
        ),
        expires_in=settings.ACCESS_TOKEN_EXPIRE_MINUTES * 60,
        refresh_token=raw_refresh,
        refresh_expires_in=settings.REFRESH_TOKEN_EXPIRE_DAYS * 86400,
        user=UserOut.model_validate(user),
    )


def _as_aware(value: datetime | None) -> datetime | None:
    """SQLite has no timezone type, so stored values come back naive (UTC)."""
    if value is None:
        return None
    return value if value.tzinfo is not None else value.replace(tzinfo=timezone.utc)


async def authenticate(
    db: AsyncSession, creds: LoginRequest, *, device: str | None = None
) -> TokenResponse | None:
    """Verify credentials and return an access token plus a refresh token."""
    result = await db.execute(select(User).where(User.username == creds.username))
    user = result.scalar_one_or_none()
    if not user or not user.is_active:
        return None
    # bcrypt runs in the event loop: verify BEFORE taking the SQLite write lock
    # so a slow hash never extends the window in which every other writer waits.
    if not verify_password(creds.password, user.hashed_password):
        return None
    from app.core.database import begin_write

    # Read-modify-write: WAL rejects a deferred read→write upgrade immediately
    # (ignoring busy_timeout), so the write lock is taken up front like every
    # other write path in this codebase.
    await begin_write(db)
    user.last_login_at = datetime.now(timezone.utc)
    raw, _row = await _issue_refresh_token(db, user.id, device=device)
    await db.commit()
    return _as_token_response(user, raw)


async def refresh_session(
    db: AsyncSession, refresh_token: str, *, device: str | None = None
) -> TokenResponse | None:
    """Exchange a refresh token for a new access/refresh pair (rotating).

    Rotation means the presented token is revoked in the same transaction that
    creates its replacement, so a leaked token is usable at most once. A
    revoked token being presented again is normally a signal that two parties
    hold the same credential, and every session of that user is dropped.

    The exception is a *lost response*: an IPv6 tunnel or a reverse proxy can
    drop the reply to a perfectly legitimate rotation, leaving the client with
    the token that was just rotated away. Without a grace window the next
    attempt looks exactly like theft, and the user was signed out of every
    device for a network hiccup. ``REFRESH_REUSE_GRACE_SECONDS`` therefore
    permits **one** replay of a token that was rotated moments ago:

    * only when it was revoked *by rotation* (``replaced_by_id`` is set), so a
      logout or a compromise sweep can never be undone;
    * only while the token itself is still unexpired;
    * only if its successor is still live — revoking the chain stays final;
    * at most once (``grace_used_at``), and measured from the rotation, so the
      reuse cannot extend the window;
    * as a logged security event, never silently.

    The replay continues the *same* chain (the successor is rotated forward),
    so no second, independent token chain is created.
    """
    from app.core.database import begin_write

    await begin_write(db)
    digest = hash_refresh_token(refresh_token)
    row = (
        await db.execute(select(RefreshToken).where(RefreshToken.token_hash == digest))
    ).scalar_one_or_none()
    if row is None:
        return None

    now = datetime.now(timezone.utc)
    expires = _as_aware(row.expires_at)

    if row.revoked_at is not None:
        recovered = await _recover_lost_rotation(db, row, now, device=device)
        if recovered is not None:
            return recovered
        # Reuse of a rotated (or revoked) token outside the grace window:
        # assume compromise and drop every live session of that user.
        await db.execute(
            RefreshToken.__table__.update()
            .where(RefreshToken.user_id == row.user_id, RefreshToken.revoked_at.is_(None))
            .values(revoked_at=now)
        )
        await db.commit()
        logger.warning("Refresh token reuse detected for user %s — all sessions revoked", row.user_id)
        return None

    if expires is None or expires <= now:
        row.revoked_at = now
        await db.commit()
        return None

    user = await db.get(User, row.user_id)
    if user is None or not user.is_active:
        return None

    row.revoked_at = now
    row.last_used_at = now
    raw, new_row = await _issue_refresh_token(db, user.id, device=device or row.device)
    await db.flush()
    row.replaced_by_id = new_row.id
    await db.commit()
    return _as_token_response(user, raw)


async def _recover_lost_rotation(
    db: AsyncSession,
    row: RefreshToken,
    now: datetime,
    *,
    device: str | None = None,
) -> TokenResponse | None:
    """Continue the chain after a replay inside the grace window.

    Returns ``None`` when the replay must not be honoured, in which case the
    caller falls back to the strict compromise handling.
    """
    grace = int(settings.REFRESH_REUSE_GRACE_SECONDS or 0)
    if grace <= 0 or row.replaced_by_id is None:
        return None
    revoked_at = _as_aware(row.revoked_at)
    expires = _as_aware(row.expires_at)
    if revoked_at is None or expires is None or expires <= now:
        return None
    if row.grace_used_at is not None:
        # Already replayed once: a second replay is theft, not a lost response.
        return None
    if (now - revoked_at).total_seconds() > grace:
        return None

    # Per-user ceiling. Two contexts that share one refresh token can otherwise
    # hand the chain back and forth: each recovery revokes the token the other
    # context still holds, whose next 401 asks for another recovery.
    hourly = await db.execute(
        select(func.count())
        .select_from(RefreshToken)
        .where(
            RefreshToken.user_id == row.user_id,
            RefreshToken.grace_used_at.is_not(None),
            RefreshToken.grace_used_at >= now - timedelta(hours=1),
        )
    )
    if int(hourly.scalar_one() or 0) >= int(settings.REFRESH_GRACE_MAX_PER_HOUR or 0):
        logger.warning(
            "Refresh grace ceiling reached for user %s — treating replay as reuse", row.user_id
        )
        return None

    successor = await db.get(RefreshToken, row.replaced_by_id)
    if successor is None or successor.user_id != row.user_id:
        return None
    if successor.revoked_at is not None or successor.grace_used_at is not None:
        # The chain was revoked (logout / compromise) or already repaired.
        return None
    successor_expires = _as_aware(successor.expires_at)
    if successor_expires is None or successor_expires <= now:
        return None

    user = await db.get(User, row.user_id)
    if user is None or not user.is_active:
        return None

    # Mark the grace use on the *old* token so it can never be replayed again,
    # and rotate the successor forward so the client ends up holding the only
    # live token of this chain.
    row.grace_used_at = now
    successor.revoked_at = now
    successor.last_used_at = now
    raw, new_row = await _issue_refresh_token(db, user.id, device=device or successor.device)
    await db.flush()
    successor.replaced_by_id = new_row.id
    await db.commit()
    logger.warning(
        "Refresh token replayed %.1fs after rotation for user %s (lost response?) — "
        "chain continued, security event recorded",
        (now - revoked_at).total_seconds(),
        row.user_id,
    )
    return _as_token_response(user, raw)


async def revoke_refresh_token(db: AsyncSession, refresh_token: str) -> bool:
    """Revoke one refresh token. Returns True when a live token was revoked.

    A rotated token's successor is revoked too. The client can legitimately be
    holding the *previous* token when the response to its last rotation was
    lost; logging out with that token used to leave the (never-seen) successor
    alive for its full 30 days, i.e. the device stayed signed in. Holding the raw
    token is proof of ownership, so walking the chain forward is safe.
    """
    from app.core.database import begin_write

    await begin_write(db)
    digest = hash_refresh_token(refresh_token)
    row = (
        await db.execute(select(RefreshToken).where(RefreshToken.token_hash == digest))
    ).scalar_one_or_none()
    if row is None:
        await db.commit()
        return False

    now = datetime.now(timezone.utc)
    revoked = row.revoked_at is None
    if revoked:
        row.revoked_at = now

    # Follow `replaced_by_id` so a logout always ends the whole rotation chain,
    # however many hops behind the client is. Bounded because each row is only
    # ever replaced once.
    current = row
    for _ in range(64):
        if current.replaced_by_id is None:
            break
        successor = await db.get(RefreshToken, current.replaced_by_id)
        if successor is None:
            break
        if successor.revoked_at is None:
            successor.revoked_at = now
            revoked = True
        current = successor

    await db.commit()
    return revoked


async def revoke_all_for_user(db: AsyncSession, user_id: int) -> int:
    """Drop every live session for a user (used after a password change)."""
    result = await db.execute(
        RefreshToken.__table__.update()
        .where(RefreshToken.user_id == user_id, RefreshToken.revoked_at.is_(None))
        .values(revoked_at=datetime.now(timezone.utc))
    )
    await db.commit()
    return int(result.rowcount or 0)


async def bootstrap_admin(db: AsyncSession) -> None:
    """Create or sync initial admin user on every startup.

    Password resolution (in order):
    1. FIRST_ADMIN_PASSWORD env var — explicit password (synced on change)
    2. Random generation — only when admin does NOT exist yet (first run)

    If the admin already exists and FIRST_ADMIN_PASSWORD is empty, the existing
    password is left untouched and no random password is generated/printed.
    """
    result = await db.execute(select(User).where(User.username == settings.INITIAL_ADMIN_USER))
    admin = result.scalar_one_or_none()

    admin_password = settings.FIRST_ADMIN_PASSWORD

    if admin is None:
        # First run — create admin
        password_source = "env" if admin_password else "random"
        if not admin_password:
            admin_password = _generate_password()
            logger.warning("=" * 60)
            logger.warning("FIRST_ADMIN_PASSWORD not set — generated random password:")
            logger.warning("  Username: %s", settings.INITIAL_ADMIN_USER)
            logger.warning("  Password: %s", admin_password)
            logger.warning("  Save this password! It will NOT be printed again.")
            logger.warning("=" * 60)

        admin = User(
            username=settings.INITIAL_ADMIN_USER,
            hashed_password=hash_password(admin_password),
            is_active=True,
            is_admin=True,
            display_name="Administrator",
        )
        db.add(admin)
        await db.commit()
        logger.info("Admin user created: %s (password source: %s)", settings.INITIAL_ADMIN_USER, password_source)
    elif admin_password and not verify_password(admin_password, admin.hashed_password):
        # FIRST_ADMIN_PASSWORD changed in env — sync it
        admin.hashed_password = hash_password(admin_password)
        await db.commit()
        logger.info("Admin password synced from FIRST_ADMIN_PASSWORD env var")
