"""Service / access model for the Cloudflare Pages control panel.

A *service* is one thing a user wants to reach (Emby, MoviePilot, DSM…).
A service owns one or more *access* entries — the different ways to open it:

    ipv6   http(s)://[<detected global IPv6>]:port/path   (rewritten on deploy)
    url    a fixed absolute URL, e.g. https://emby.example.com:2053
    lan    http(s)://<fixed host>:port/path               (home network only)
    path   a same-origin sub-path, e.g. /emby/            (reverse proxy)

Keeping the API address out of the service record is what makes "one
container, several entry points" a data-model property instead of a string
the user has to assemble by hand.

Backwards compatibility: the legacy shapes are still accepted by
``normalize_services`` — a plain list of ``{name, port, ssl}``, a
``{"name": "url"}`` mapping, or the ``services_json`` string form.
"""

from __future__ import annotations

import json
import re
from typing import Any

ACCESS_KINDS = ("ipv6", "url", "lan", "path")

_KIND_LABELS = {
    "ipv6": "IPv6",
    "url": "外网",
    "lan": "局域网",
    "path": "反代路径",
}

#: Schemes we accept on an explicit ``url`` access.
_URL_RE = re.compile(r"^(?:[a-z][a-z0-9+.\-]*)://", re.IGNORECASE)

#: Slug used for the short link (``/<slug>``) and as a stable service key.
_SLUG_STRIP_RE = re.compile(r"[^a-z0-9\-]+")


def _first_str(*values: Any) -> str:
    for value in values:
        if isinstance(value, str) and value.strip():
            return value.strip()
    return ""


def _to_int(value: Any, default: int = 0) -> int:
    try:
        return int(str(value).strip())
    except (TypeError, ValueError, AttributeError):
        return default


def _to_bool(value: Any, default: bool = False) -> bool:
    if isinstance(value, bool):
        return value
    if isinstance(value, str):
        low = value.strip().lower()
        if low in ("1", "true", "yes", "on"):
            return True
        if low in ("0", "false", "no", "off", ""):
            return False
    if isinstance(value, (int, float)):
        return bool(value)
    return default


def make_slug(raw: str, fallback: str = "service") -> str:
    """ASCII-safe short-link slug (Pages `_redirects` wants a plain path)."""
    slug = _SLUG_STRIP_RE.sub("-", (raw or "").lower()).strip("-")
    return slug or fallback


def _ensure_url_scheme(url: str) -> str:
    url = (url or "").strip()
    if not url:
        return ""
    if not _URL_RE.match(url):
        url = f"http://{url}"
    return url


def _join_path(path: str) -> str:
    path = (path or "").strip()
    if not path:
        return ""
    return path if path.startswith("/") else f"/{path}"


# ── access normalization ─────────────────────────────────────────────


def normalize_access_list(raw: Any, legacy: dict[str, Any] | None = None) -> list[dict[str, Any]]:
    """Normalize a service's ``access`` list.

    ``legacy`` carries the pre-2.0 single-address fields (``url`` / ``port`` /
    ``ssl`` / ``path``) so an untouched config keeps working unchanged.
    """
    items: list[Any]
    if isinstance(raw, str):
        try:
            parsed = json.loads(raw) if raw.strip() else []
        except (ValueError, TypeError):
            parsed = []
        items = parsed if isinstance(parsed, list) else []
    elif isinstance(raw, list):
        items = raw
    else:
        items = []

    out: list[dict[str, Any]] = []
    for idx, item in enumerate(items):
        if not isinstance(item, dict):
            continue
        kind = str(item.get("kind") or "").strip().lower()
        if kind not in ACCESS_KINDS:
            # Infer: an absolute URL means "url", a host means "lan",
            # a bare path means "path", otherwise fall back to a port.
            if _first_str(item.get("url")):
                kind = "url"
            elif _first_str(item.get("host")):
                kind = "lan"
            elif _first_str(item.get("path")) and not item.get("port"):
                kind = "path"
            else:
                kind = "ipv6"

        entry: dict[str, Any] = {
            "kind": kind,
            "label": _first_str(item.get("label"), _KIND_LABELS.get(kind, kind)),
            "enabled": _to_bool(item.get("enabled"), True),
        }
        if kind == "url":
            entry["url"] = _ensure_url_scheme(_first_str(item.get("url")))
        elif kind == "lan":
            entry["host"] = _first_str(item.get("host"))
            entry["port"] = _to_int(item.get("port"), 0)
            entry["ssl"] = _to_bool(item.get("ssl"), False)
            entry["path"] = _join_path(_first_str(item.get("path")))
        elif kind == "path":
            entry["path"] = _join_path(_first_str(item.get("path")))
        else:  # ipv6
            entry["port"] = _to_int(item.get("port"), 0)
            entry["ssl"] = _to_bool(item.get("ssl"), False)
            entry["path"] = _join_path(_first_str(item.get("path")))
        entry["primary"] = _to_bool(item.get("primary"), False)
        out.append(entry)

    if not out and legacy:
        # Pre-2.0 shape: a single address per service.
        explicit = _first_str(legacy.get("url"))
        port = _to_int(legacy.get("port"), 0)
        if explicit:
            out.append(
                {
                    "kind": "url",
                    "label": _KIND_LABELS["url"],
                    "url": _ensure_url_scheme(explicit),
                    "enabled": True,
                    "primary": True,
                }
            )
        elif port:
            out.append(
                {
                    "kind": "ipv6",
                    "label": _KIND_LABELS["ipv6"],
                    "port": port,
                    "ssl": _to_bool(legacy.get("ssl"), False),
                    "path": _join_path(_first_str(legacy.get("path"))),
                    "enabled": True,
                    "primary": True,
                }
            )

    # Exactly one primary, and only when the entry is actually reachable.
    enabled = [a for a in out if a.get("enabled", True)]
    primary_idx = next((i for i, a in enumerate(out) if a.get("primary")), None)
    if primary_idx is None or out[primary_idx] not in enabled:
        for a in out:
            a["primary"] = False
        if enabled:
            enabled[0]["primary"] = True

    return out


# ── service normalization ────────────────────────────────────────────


def _normalize_one_service(item: dict[str, Any], index: int, group: str | None) -> dict[str, Any]:
    name = _first_str(item.get("name"), item.get("title"), f"Service {index + 1}")
    service = {
        "id": _first_str(item.get("id"), make_slug(name, f"svc{index + 1}")),
        "name": name,
        "group": _first_str(item.get("group"), group or "其他"),
        "container": _first_str(item.get("container"), item.get("container_name")),
        "icon": _first_str(item.get("icon")),
        "description": _first_str(item.get("description")),
        "enabled": _to_bool(item.get("enabled"), True),
        "access": normalize_access_list(item.get("access"), legacy=item),
    }
    slug = _first_str(item.get("slug"))
    service["slug"] = make_slug(slug or service["id"] or name, f"svc{index + 1}")
    if not service["container"]:
        service["container"] = ""
    return service


def normalize_services(value: Any) -> list[dict[str, Any]]:
    """Normalize the whole ``services`` config value into the v2 shape."""
    raw: Any = value
    if isinstance(raw, str):
        raw = raw.strip()
        if not raw:
            return []
        try:
            raw = json.loads(raw)
        except (ValueError, TypeError):
            return []

    if isinstance(raw, dict):
        # Legacy mapping form {"Emby": "http://..."} — a name never appears
        # twice there, so ordering loss is acceptable.
        if "services" in raw and isinstance(raw["services"], list):
            raw = raw["services"]
        else:
            return [
                _normalize_one_service(
                    {"name": str(k), "url": str(v), "enabled": True}, i, None
                )
                for i, (k, v) in enumerate(raw.items())
            ]

    if not isinstance(raw, list):
        return []

    out: list[dict[str, Any]] = []
    used_ids: set[str] = set()
    for idx, item in enumerate(raw):
        if not isinstance(item, dict):
            continue
        service = _normalize_one_service(item, idx, None)
        # Keep ids unique so the editor's React keys stay stable.
        base = service["id"]
        candidate, n = base, 2
        while candidate in used_ids:
            candidate = f"{base}-{n}"
            n += 1
        service["id"] = candidate
        used_ids.add(candidate)
        out.append(service)
    return out


# ── URL resolution ───────────────────────────────────────────────────


def resolve_access_url(access: dict[str, Any], ipv6: str) -> str:
    """Return the clickable URL for one access entry, or ``""`` if unusable."""
    kind = access.get("kind")
    if kind == "url":
        return _first_str(access.get("url"))
    if kind == "path":
        return _join_path(_first_str(access.get("path"))) or "/"
    if kind == "lan":
        host = _first_str(access.get("host"))
        if not host:
            return ""
        proto = "https" if access.get("ssl") else "http"
        port = _to_int(access.get("port"), 0)
        netloc = host if not port else f"{host}:{port}"
        return f"{proto}://{netloc}{_join_path(_first_str(access.get('path')))}"
    # ipv6
    if not ipv6:
        return ""
    proto = "https" if access.get("ssl") else "http"
    port = _to_int(access.get("port"), 0)
    if not port:
        return ""
    return f"{proto}://[{ipv6}]:{port}{_join_path(_first_str(access.get('path')))}"


def service_accesses(service: dict[str, Any], ipv6: str) -> list[dict[str, Any]]:
    """Resolved access rows for rendering: ``{label, kind, url, primary}``."""
    resolved: list[dict[str, Any]] = []
    for access in service.get("access") or []:
        if access.get("enabled", True) is False:
            continue
        resolved.append(
            {
                "kind": access.get("kind"),
                "label": access.get("label") or _KIND_LABELS.get(access.get("kind"), "打开"),
                "url": resolve_access_url(access, ipv6),
                "primary": bool(access.get("primary")),
            }
        )
    return resolved


def primary_url(service: dict[str, Any], ipv6: str) -> str:
    """The URL a card click should open (first *resolvable* primary)."""
    accesses = service_accesses(service, ipv6)
    for item in accesses:
        if item["url"] and item["primary"]:
            return item["url"]
    for item in accesses:
        if item["url"]:
            return item["url"]
    return ""


def redirect_rules(services: list[dict[str, Any]], ipv6: str) -> list[str]:
    """`_redirects` lines giving every service a stable short link."""
    lines: list[str] = []
    seen: set[str] = set()
    for service in services:
        if service.get("enabled", True) is False:
            continue
        slug = _first_str(service.get("slug"))
        if not slug or slug in seen:
            continue
        target = primary_url(service, ipv6)
        if not target or target.startswith("/"):
            continue
        seen.add(slug)
        lines.append(f"/{slug}    {target}    302")
    return lines
