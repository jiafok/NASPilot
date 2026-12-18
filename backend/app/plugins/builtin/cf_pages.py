"""Cloudflare Pages deploy plugin based on update_cloudflare.sh behavior."""

from __future__ import annotations

import asyncio
import base64
import hashlib
import html
import ipaddress
import json
import logging
import os
import re
import socket
import tempfile
import time
from datetime import datetime
from pathlib import Path
from typing import Any

import httpx

from app.plugins.builtin.cf_pages_access import (
    normalize_services,
    primary_url,
    redirect_rules,
    service_accesses,
)
from app.plugins.registry import PluginBase, PluginMeta

logger = logging.getLogger("naspilot.plugin.cloudflare_pages")

PAGES_URL_RE = re.compile(r"https://[a-zA-Z0-9._-]+\.pages\.dev")


def _first_str(*values: Any) -> str:
    for value in values:
        if isinstance(value, str) and value.strip():
            return value.strip()
    return ""


def _service_groups(services: list[dict[str, Any]]) -> list[tuple[str, list[dict[str, Any]]]]:
    """Group enabled services by their ``group`` label, preserving order."""
    groups: dict[str, list[dict[str, Any]]] = {}
    for service in services:
        if service.get("enabled", True) is False:
            continue
        groups.setdefault(str(service.get("group") or "其他"), []).append(service)
    return list(groups.items())


def _service_hue(name: str) -> int:
    """Stable per-service accent hue, so cards are not all the same slate grey.

    Derived from the display name rather than user config: no extra field to
    maintain, and the colour does not change when an access entry is edited.
    """
    digest = hashlib.md5((name or "?").encode("utf-8")).digest()
    return int(digest[0] * 360 / 256)


def _build_html(services: list[dict[str, Any]], ipv6: str) -> str:
    """Render the control panel: one card per service, one chip per access."""
    now_cn = datetime.now().strftime("%Y-%m-%d %H:%M")
    enabled = [s for s in services if s.get("enabled", True) is not False]
    groups = _service_groups(services)
    total_cards = len(enabled)

    parts = [
        "<!doctype html>",
        "<html lang='zh-CN'><head><meta charset='utf-8'>",
        "<meta name='viewport' content='width=device-width,initial-scale=1'>",
        "<meta name='color-scheme' content='dark'>",
        "<title>家庭 NAS 控制面板</title>",
        "<style>",
        ":root{color-scheme:dark;",
        "--bg:#080b11;--bg2:#0b111b;",
        "--panel:rgba(255,255,255,.032);--panel-hi:rgba(255,255,255,.055);",
        "--border:rgba(255,255,255,.075);--border-hi:rgba(255,255,255,.16);",
        "--text:#e9f0fa;--sub:#93a7c0;--faint:#61748c;",
        "--accent:#5aa2ff;",
        "--mono:ui-monospace,SFMono-Regular,'SF Mono',Menlo,Consolas,monospace}",

        "*{box-sizing:border-box}",
        "html{-webkit-text-size-adjust:100%}",
        "body{margin:0;min-height:100vh;color:var(--text);",
        "background:",
        "radial-gradient(900px 460px at 8% -12%,rgba(48,88,150,.28),transparent 62%),",
        "radial-gradient(820px 420px at 96% -6%,rgba(96,60,160,.20),transparent 58%),",
        "radial-gradient(700px 500px at 50% 110%,rgba(30,90,140,.14),transparent 60%),",
        "linear-gradient(180deg,var(--bg) 0%,var(--bg2) 100%);",
        "background-attachment:fixed;",
        "font-family:system-ui,-apple-system,'Segoe UI',Roboto,'Helvetica Neue',Arial,sans-serif;",
        "font-size:15px;line-height:1.55;",
        "-webkit-font-smoothing:antialiased}",

        ".wrap{max-width:1080px;margin:0 auto;padding:44px 22px 72px}",

        # === header ===
        "header{margin-bottom:30px}",
        "h1{margin:0;font-size:25px;font-weight:640;letter-spacing:-.021em;",
        "display:flex;align-items:center;gap:11px}",
        ".mark{width:30px;height:30px;border-radius:9px;display:grid;place-items:center;",
        "font-size:14px;font-weight:700;color:#cfe4ff;flex:0 0 auto;",
        "background:linear-gradient(150deg,#2b4a72,#1a2c45);",
        "border:1px solid rgba(120,170,240,.30);",
        "box-shadow:inset 0 1px 0 rgba(180,215,255,.20),0 4px 14px -6px rgba(0,0,0,.8)}",
        ".meta{display:flex;gap:7px;flex-wrap:wrap;margin-top:13px}",
        ".tag{display:inline-flex;align-items:center;gap:7px;",
        "font-size:12px;padding:4px 11px;border-radius:999px;",
        "border:1px solid var(--border);background:rgba(255,255,255,.032);color:var(--sub)}",
        ".tag b{color:#a9c0da;font-weight:600;font-variant-numeric:tabular-nums}",
        ".tag.ip b{font-family:var(--mono);font-size:11px;letter-spacing:-.02em}",
        ".dot{width:6px;height:6px;border-radius:50%;background:#3ddc97;",
        "box-shadow:0 0 0 3px rgba(61,220,151,.15)}",

        # === search ===
        ".toolbar{display:flex;align-items:center;gap:11px;flex-wrap:wrap;margin-bottom:6px}",
        ".field{position:relative;flex:1 1 240px;min-width:180px;display:flex}",
        ".field svg{position:absolute;left:12px;top:50%;transform:translateY(-50%);",
        "width:15px;height:15px;stroke:var(--faint);fill:none;stroke-width:1.9;pointer-events:none}",
        "#q{width:100%;padding:10px 13px 10px 35px;font-size:14px;color:var(--text);",
        "background:rgba(255,255,255,.038);border:1px solid var(--border);",
        "border-radius:11px;outline:none;transition:border-color .15s,box-shadow .15s,background .15s}",
        "#q::placeholder{color:var(--faint)}",
        "#q:focus{border-color:rgba(90,162,255,.55);background:rgba(255,255,255,.055);",
        "box-shadow:0 0 0 3px rgba(90,162,255,.13)}",
        ".count{font-size:12px;color:var(--faint);white-space:nowrap;",
        "font-variant-numeric:tabular-nums}",

        # === group ===
        ".group{margin:34px 0 14px;display:flex;align-items:center;gap:9px}",
        ".group-name{font-size:11.5px;font-weight:650;letter-spacing:.11em;",
        "text-transform:uppercase;color:#8ba1bc;white-space:nowrap}",
        ".group-count{font-size:10.5px;font-weight:600;color:var(--faint);",
        "border:1px solid var(--border);background:rgba(255,255,255,.045);",
        "border-radius:999px;padding:0 7px;line-height:17px;",
        "font-variant-numeric:tabular-nums}",
        ".group::after{content:'';flex:1;height:1px;",
        "background:linear-gradient(90deg,var(--border),transparent)}",

        # === grid ===
        ".grid{display:grid;gap:13px;align-items:stretch;",
        "grid-template-columns:repeat(auto-fill,minmax(252px,1fr))}",

        # === card ===
        ".card{--h:210;position:relative;display:flex;flex-direction:column;",
        "min-height:112px;",
        "background:linear-gradient(180deg,var(--panel),rgba(255,255,255,.012));",
        "border:1px solid var(--border);border-radius:15px;overflow:hidden;",
        "transition:border-color .18s,background .18s,transform .18s,box-shadow .18s}",
        ".card::before{content:'';position:absolute;top:0;left:0;right:0;height:2px;",
        "background:linear-gradient(90deg,transparent,hsl(var(--h) 82% 62% / .85),transparent);",
        "opacity:0;transition:opacity .18s;pointer-events:none}",
        ".card:hover{transform:translateY(-2px);border-color:var(--border-hi);",
        "background:linear-gradient(180deg,var(--panel-hi),rgba(255,255,255,.015));",
        "box-shadow:0 10px 28px -14px rgba(0,0,0,.9)}",
        ".card:hover::before{opacity:1}",
        ".card:focus-within{border-color:rgba(90,162,255,.5)}",

        ".card-main{display:flex;align-items:center;gap:12px;",
        "padding:15px 15px 12px;text-decoration:none;color:inherit}",
        ".card-main:focus-visible{outline:2px solid var(--accent);outline-offset:-2px}",

        ".icon{flex:0 0 auto;width:37px;height:37px;border-radius:11px;",
        "display:grid;place-items:center;font-size:15px;font-weight:700;",
        "letter-spacing:-.02em;",
        "color:hsl(var(--h) 92% 85%);",
        "background:linear-gradient(152deg,hsl(var(--h) 58% 25%),hsl(var(--h) 52% 14%));",
        "border:1px solid hsl(var(--h) 62% 42% / .5);",
        "box-shadow:inset 0 1px 0 hsl(var(--h) 90% 78% / .18)}",

        ".card-text{min-width:0;flex:1}",
        ".card-title{display:block;font-size:14.5px;font-weight:600;letter-spacing:-.012em;",
        "white-space:nowrap;overflow:hidden;text-overflow:ellipsis}",
        ".card-sub{display:block;font-size:11.5px;color:var(--faint);margin-top:1px;",
        "white-space:nowrap;overflow:hidden;text-overflow:ellipsis}",
        ".arrow{margin-left:auto;color:var(--faint);display:flex;flex:0 0 auto;",
        "opacity:0;transform:translateX(-4px);transition:opacity .18s,transform .18s,color .18s}",
        ".arrow svg{width:15px;height:15px;stroke:currentColor;fill:none;stroke-width:2}",
        ".card:hover .arrow{opacity:1;transform:translateX(0);color:hsl(var(--h) 85% 72%)}",

        # === single destination: show the resolved target, so the card is not bare ===
        ".host{padding:0 15px 13px;margin-top:auto;",
        "font-family:var(--mono);font-size:10.5px;color:var(--faint);",
        "white-space:nowrap;overflow:hidden;text-overflow:ellipsis;",
        "letter-spacing:-.02em}",

        ".chips{display:flex;flex-wrap:wrap;gap:6px;padding:0 15px 13px;margin-top:auto}",
        ".chip{display:inline-flex;align-items:center;gap:6px;",
        "font-size:12px;font-weight:500;text-decoration:none;",
        "padding:4px 9px 4px 6px;border-radius:8px;",
        "border:1px solid var(--border);color:#a7bbd2;",
        "background:rgba(255,255,255,.025);",
        "transition:background .15s,border-color .15s,color .15s}",
        ".chip:hover{border-color:var(--border-hi);color:#fff;background:rgba(255,255,255,.075)}",
        ".chip .k{font-size:9px;font-weight:700;letter-spacing:.07em;",
        "text-transform:uppercase;color:var(--faint);",
        "background:rgba(255,255,255,.06);border-radius:4px;padding:2px 5px;line-height:1}",
        ".chip.primary{color:hsl(var(--h) 92% 87%);",
        "border-color:hsl(var(--h) 70% 58% / .45);",
        "background:hsl(var(--h) 68% 50% / .16)}",
        ".chip.primary .k{color:hsl(var(--h) 92% 87%);background:hsl(var(--h) 70% 60% / .22)}",
        ".chip.primary:hover{background:hsl(var(--h) 68% 50% / .26);border-color:hsl(var(--h) 75% 62% / .65)}",

        # === card with nothing reachable ===
        ".card.dead{background:repeating-linear-gradient(135deg,",
        "rgba(255,255,255,.016) 0 10px,rgba(255,255,255,.006) 10px 20px)}",
        ".card.dead .icon{color:#8a7a63;background:linear-gradient(152deg,#33291c,#231c13);",
        "border-color:rgba(190,150,100,.32)}",
        ".card.dead .card-title{color:#c4b49c}",
        ".card.dead .chips{padding-top:0}",
        ".warn{display:flex;align-items:center;gap:6px;padding:0 15px 14px;",
        "font-size:11.5px;color:#c99a68}",
        ".warn::before{content:'';width:5px;height:5px;border-radius:50%;",
        "background:#c99a68;flex:0 0 auto}",

        # === empty ===
        ".empty{margin-top:44px;padding:52px 26px;text-align:center;",
        "border:1px dashed rgba(255,255,255,.12);border-radius:15px;",
        "background:rgba(255,255,255,.014);color:var(--sub);font-size:13.5px}",
        ".empty strong{display:block;color:var(--text);margin-bottom:7px;",
        "font-size:15px;font-weight:600}",

        "@media (max-width:560px){",
        ".wrap{padding:26px 14px 52px}h1{font-size:20px}",
        ".grid{grid-template-columns:1fr;gap:11px}",
        ".card-main{padding:13px 13px 11px}.host{padding:0 13px 12px}",
        ".chips{padding:0 13px 12px}.warn{padding:0 13px 13px}",
        ".group{margin:26px 0 11px}}",
        "@media (prefers-reduced-motion:reduce){",
        "*{transition:none!important}.card:hover{transform:none}}",
        "</style></head><body><div class='wrap'>",

        # ── header ──
        "<header>",
        "<h1><span class='mark' aria-hidden='true'>N</span>家庭 NAS 控制面板</h1>",
        "<div class='meta'>",
        f"<span class='tag'><i class='dot'></i><b>{total_cards}</b> 个服务</span>",
        f"<span class='tag ip'>IPv6<b>{html.escape(ipv6 or '未检测到')}</b></span>",
        f"<span class='tag'>更新于 {html.escape(now_cn)}</span>",
        "</div></header>",
    ]

    # The search box only earns its space once the list is long enough to scan.
    if total_cards >= 4:
        parts.append(
            "<div class='toolbar'>"
            "<label class='field'>"
            "<svg viewBox='0 0 24 24' aria-hidden='true'>"
            "<circle cx='11' cy='11' r='7'/><path d='M16.5 16.5 21 21'/></svg>"
            "<input id='q' type='search' autocomplete='off' "
            "placeholder='搜索服务…' aria-label='搜索服务'>"
            "</label>"
            f"<span class='count' id='c'>{total_cards} 个服务</span>"
            "</div>"
        )

    arrow = (
        "<span class='arrow' aria-hidden='true'>"
        "<svg viewBox='0 0 24 24'><path d='M9 6l6 6-6 6'/></svg></span>"
    )

    rendered_any = False
    for group, items in groups:
        parts.append(
            "<div class='group'>"
            f"<span class='group-name'>{html.escape(group)}</span>"
            f"<span class='group-count'>{len(items)}</span>"
            "</div><div class='grid'>"
        )
        for service in items:
            name_raw = str(service.get("name") or "未命名")
            name = html.escape(name_raw)
            accesses = service_accesses(service, ipv6)
            main_url = primary_url(service, ipv6)
            container = str(service.get("container") or "")
            desc = str(service.get("description") or "")
            sub = html.escape(" · ".join(x for x in (container, desc) if x))
            initial = html.escape(name_raw.strip()[:1].upper() or "?")
            data_name = html.escape(name_raw.lower(), quote=True)
            hue = _service_hue(name_raw)

            cls = "card dead" if not main_url else "card"
            head = (
                f"<span class='icon' aria-hidden='true'>{initial}</span>"
                f"<span class='card-text'><span class='card-title'>{name}</span>"
                + (f"<span class='card-sub'>{sub}</span>" if sub else "")
                + "</span>"
                + (arrow if main_url else "")
            )

            if main_url:
                rendered_any = True
                safe_main = html.escape(main_url, quote=True)
                parts.append(
                    f"<div class='{cls}' style='--h:{hue}' data-name='{data_name}'>"
                    f"<a class='card-main' href='{safe_main}' target='_blank' "
                    f"rel='noopener noreferrer' title='{safe_main}'>{head}</a>"
                )
            else:
                parts.append(
                    f"<div class='{cls}' style='--h:{hue}' data-name='{data_name}'>"
                    f"<div class='card-main'>{head}</div>"
                )

            chips = [a for a in accesses if a.get("url")]
            if chips and main_url and len(chips) > 1:
                # Several destinations: give each one its own link.
                parts.append("<div class='chips'>")
                for access in chips:
                    chip_cls = "chip primary" if access.get("primary") else "chip"
                    safe = html.escape(access["url"], quote=True)
                    label = html.escape(str(access.get("label") or "打开"))
                    kind = html.escape(str(access.get("kind") or ""))
                    parts.append(
                        f"<a class='{chip_cls}' href='{safe}' target='_blank' "
                        f"rel='noopener noreferrer' title='{safe}'>"
                        f"<span class='k'>{kind}</span>{label}</a>"
                    )
                parts.append("</div>")
            elif main_url:
                # A single destination is the card link itself; showing it as a
                # bare card looked unfinished, so surface the target instead.
                parts.append(f"<div class='host'>{html.escape(main_url)}</div>")
            else:
                parts.append("<div class='warn'>没有可用的访问入口</div>")
            parts.append("</div>")
        parts.append("</div>")

    if not rendered_any:
        parts.append(
            "<div class='empty'><strong>还没有可用的入口</strong>"
            "请先在 NASPilot 的 Cloudflare Pages 配置里添加服务与访问入口，"
            "并确认已检测到公网 IPv6。</div>"
        )

    # Tiny progressive enhancement: filter cards by name. No external assets
    # and no framework — the panel must work from a phone over IPv6.
    if total_cards >= 4:
        parts.append(
            "<script>(function(){"
            "var q=document.getElementById('q'),c=document.getElementById('c');"
            "if(!q)return;var all=document.querySelectorAll('.card'),"
            "grp=document.querySelectorAll('.group'),n=all.length;"
            "function sync(){"
            "for(var g=0;g<grp.length;g++){"
            "var box=grp[g].nextElementSibling,vis=0;"
            "if(!box)continue;"
            "for(var k=0;k<box.children.length;k++){"
            "if(box.children[k].style.display!=='none')vis++;}"
            "grp[g].style.display=vis?'':'none';box.style.display=vis?'':'none';}}"
            "q.addEventListener('input',function(){"
            "var v=q.value.trim().toLowerCase(),shown=0;"
            "for(var i=0;i<all.length;i++){"
            "var m=!v||(all[i].getAttribute('data-name')||'').indexOf(v)>=0;"
            "all[i].style.display=m?'':'none';if(m)shown++;}"
            "if(c)c.textContent=v?(shown+' / '+n+' 个服务'):(n+' 个服务');"
            "sync();});"
            "})();</script>"
        )

    parts.append("</div></body></html>")
    return "".join(parts)


async def _detect_ipv6(iface: str) -> str:
    """Detect a public IPv6 address.

    Resolution order:
    1. Read /proc/net/if_inet6 (only works in host network mode, or bridge
       with IPv6 enabled).
    2. Hostname resolution via getaddrinfo.
    3. Public probe (ipv6.icanhazip.com / api6.ipify.org) — this returns the
       IPv6 source address of the container's egress, which works regardless
       of host vs bridge networking.
    """

    def _read_ipv6_addresses() -> list[str]:
        candidates: list[str] = []
        try:
            with open("/proc/net/if_inet6", encoding="ascii") as f:
                for line in f:
                    fields = line.split()
                    if len(fields) < 6:
                        continue
                    address_hex, scope, interface = fields[0], fields[3], fields[5]
                    # Scope 00 is global; scope 20 is link-local.
                    if iface and interface != iface:
                        continue
                    if scope != "00":
                        continue
                    # /proc/net/if_inet6 stores addresses as 32 hex chars
                    # without colons — reformat to IPv6 colon notation
                    raw = address_hex.strip()
                    if len(raw) >= 32:
                        parts = [raw[i:i+4] for i in range(0, 32, 4)]
                        normalized = ":".join(parts)
                    else:
                        normalized = raw
                    address = str(ipaddress.IPv6Address(normalized))
                    if ipaddress.IPv6Address(address).is_global:
                        candidates.append(address)
        except (FileNotFoundError, OSError, ValueError):
            pass

        if candidates:
            return candidates

        try:
            hostname = socket.gethostname()
            for item in socket.getaddrinfo(hostname, None, socket.AF_INET6):
                address = item[4][0].split("%", 1)[0]
                parsed = ipaddress.IPv6Address(address)
                if parsed.is_global and address not in candidates:
                    candidates.append(address)
        except (OSError, ValueError):
            pass
        return candidates

    async def _probe_public_ipv6() -> str:
        for url in ["https://ipv6.icanhazip.com", "https://api6.ipify.org"]:
            try:
                async with httpx.AsyncClient(timeout=15) as client:
                    resp = await client.get(url)
                    ip = resp.text.strip()
                    if ip:
                        parsed = ipaddress.IPv6Address(ip)
                        if parsed.is_global:
                            return ip
            except Exception:
                continue
        return ""

    candidates = await asyncio.to_thread(_read_ipv6_addresses)
    if candidates:
        return candidates[0]
    # Bridge networks don't expose the host's global IPv6 in /proc/net/if_inet6,
    # so fall back to a public egress probe to match what DDNS would report.
    return await _probe_public_ipv6()


def _asset_hash(data: bytes) -> str:
    """Stable content hash used as the manifest key.

    Cloudflare treats this as a client-side deduplication key only: the server
    stores files by the hash we choose, and `check-missing` tells us which
    hashes it has not seen. Wrangler happens to use xxhash64, but nothing
    requires that — any deterministic 32-char hex digest works, and using one
    we can compute here removes the Node dependency entirely.
    """
    return hashlib.md5(data).hexdigest()


#: Pages caps a single deployment at 20,000 files / 25 MiB per file.
MAX_ASSETS = 20000
MAX_ASSET_BYTES = 25 * 1024 * 1024

#: Cloudflare rejects oversized asset-upload batches; wrangler uses 40 MiB.
MAX_UPLOAD_BATCH_BYTES = 40 * 1024 * 1024


def _collect_files(outdir: str) -> list[tuple[str, bytes]]:
    """Read every deployable file, keyed by its `/`-prefixed path."""
    files: list[tuple[str, bytes]] = []
    base = Path(outdir)
    for path in sorted(base.rglob("*")):
        if not path.is_file() or path.is_symlink():
            continue
        rel = path.relative_to(base).as_posix()
        data = path.read_bytes()
        if len(data) > MAX_ASSET_BYTES:
            raise RuntimeError(
                f"{rel} 超过 Pages 单文件上限 25 MiB（{len(data)} 字节）"
            )
        files.append((f"/{rel}", data))
    if not files:
        raise RuntimeError("部署目录为空")
    if len(files) > MAX_ASSETS:
        raise RuntimeError(f"文件数 {len(files)} 超过 Pages 上限 {MAX_ASSETS}")
    return files


def _content_type(name: str) -> str:
    import mimetypes

    guessed, _ = mimetypes.guess_type(name)
    return guessed or "application/octet-stream"


class _PagesApi:
    """Minimal Cloudflare Pages client for Direct Upload deployments."""

    BASE = "https://api.cloudflare.com/client/v4"

    def __init__(self, token: str, account_id: str, project: str) -> None:
        self._token = token
        self._account = account_id
        self._project = project

    @property
    def _auth(self) -> dict[str, str]:
        return {"Authorization": f"Bearer {self._token}"}

    def _project_url(self, suffix: str = "") -> str:
        return f"{self.BASE}/accounts/{self._account}/pages/projects/{self._project}{suffix}"

    @staticmethod
    def _raise_for_errors(payload: dict, context: str) -> dict:
        if payload.get("success") is False:
            errors = payload.get("errors") or []
            detail = "; ".join(
                str(e.get("message") or e) if isinstance(e, dict) else str(e)
                for e in errors
            ) or "unknown error"
            raise RuntimeError(f"{context} 失败: {detail}")
        return payload.get("result") or {}

    async def ensure_project(self) -> dict:
        """Create the Pages project when it does not exist yet."""
        async with httpx.AsyncClient(timeout=30) as client:
            resp = await client.get(self._project_url(), headers=self._auth)
            if resp.status_code == 200:
                return resp.json().get("result") or {}
            if resp.status_code != 404:
                raise RuntimeError(
                    f"查询 Pages 项目失败 HTTP {resp.status_code}: {resp.text[:300]}"
                )
            create = await client.post(
                f"{self.BASE}/accounts/{self._account}/pages/projects",
                headers={**self._auth, "Content-Type": "application/json"},
                json={"name": self._project, "production_branch": "main"},
            )
            if create.status_code == 409:  # created concurrently — fine
                return {}
            if create.status_code >= 400:
                raise RuntimeError(
                    f"创建 Pages 项目失败 HTTP {create.status_code}: {create.text[:300]}"
                )
            return create.json().get("result") or {}

    async def upload_token(self) -> str:
        """Short-lived JWT used to authorise asset transfers."""
        async with httpx.AsyncClient(timeout=30) as client:
            resp = await client.get(
                self._project_url("/upload-token"), headers=self._auth
            )
            payload = resp.json() if resp.content else {}
            if resp.status_code >= 400:
                raise RuntimeError(
                    f"获取上传令牌失败 HTTP {resp.status_code}: {resp.text[:300]}"
                )
            result = self._raise_for_errors(payload, "获取上传令牌")
            token = str(result.get("jwt") or "")
            if not token:
                raise RuntimeError("上传令牌为空")
            return token

    async def check_missing(self, jwt: str, hashes: list[str]) -> set[str]:
        """Ask which hashes still need uploading."""
        async with httpx.AsyncClient(timeout=60) as client:
            resp = await client.post(
                f"{self.BASE}/pages/assets/check-missing",
                headers={"Authorization": f"Bearer {jwt}", "Content-Type": "application/json"},
                json={"hashes": hashes},
            )
            if resp.status_code >= 400:
                raise RuntimeError(
                    f"check-missing 失败 HTTP {resp.status_code}: {resp.text[:300]}"
                )
            result = self._raise_for_errors(resp.json(), "check-missing")
            return set(result if isinstance(result, list) else [])

    async def upload_assets(
        self, jwt: str, items: list[tuple[str, str, bytes]]
    ) -> None:
        """Upload `(hash, content_type, data)` triples in size-bounded batches.

        Cloudflare rejects batches above ~40 MiB, so a single large HTML page
        plus its siblings must be split rather than sent in one request.
        """
        batches: list[list[tuple[str, str, bytes]]] = []
        current: list[tuple[str, str, bytes]] = []
        current_bytes = 0
        for item in items:
            cost = len(item[2]) * 4 // 3 + 256  # base64 inflation + JSON overhead
            if current and current_bytes + cost > MAX_UPLOAD_BATCH_BYTES:
                batches.append(current)
                current, current_bytes = [], 0
            current.append(item)
            current_bytes += cost
        if current:
            batches.append(current)

        headers = {"Authorization": f"Bearer {jwt}", "Content-Type": "application/json"}
        async with httpx.AsyncClient(timeout=300) as client:
            for batch in batches:
                payload = [
                    {
                        "key": digest,
                        "value": base64.b64encode(data).decode("ascii"),
                        "metadata": {"contentType": content_type},
                        "base64": True,
                    }
                    for digest, content_type, data in batch
                ]
                resp = await client.post(
                    f"{self.BASE}/pages/assets/upload", headers=headers, json=payload
                )
                if resp.status_code >= 400:
                    raise RuntimeError(
                        f"上传资源失败 HTTP {resp.status_code}: {resp.text[:300]}"
                    )
                self._raise_for_errors(resp.json(), "上传资源")

    async def upsert_hashes(self, jwt: str, hashes: list[str]) -> None:
        """Best-effort: remember these hashes so the next deploy skips them.

        A failure here only costs upload bandwidth next time, never correctness.
        """
        try:
            async with httpx.AsyncClient(timeout=30) as client:
                await client.post(
                    f"{self.BASE}/pages/assets/upsert-hashes",
                    headers={
                        "Authorization": f"Bearer {jwt}",
                        "Content-Type": "application/json",
                    },
                    json={"hashes": hashes},
                )
        except Exception:  # noqa: BLE001 - purely an optimisation
            pass

    async def create_deployment(
        self, manifest: dict[str, str], commit_message: str, branch: str,
        deployment_files: dict[str, bytes] | None = None,
    ) -> dict:
        """Create the deployment from the uploaded manifest."""
        data = {
            "manifest": json.dumps(manifest),
            "branch": branch,
            "commit_message": commit_message,
        }
        async with httpx.AsyncClient(timeout=120) as client:
            resp = await client.post(
                self._project_url("/deployments"),
                headers=self._auth,
                data=data,
                files={name: (name, content) for name, content in (deployment_files or {}).items()},
            )
            if resp.status_code >= 400:
                raise RuntimeError(
                    f"创建部署失败 HTTP {resp.status_code}: {resp.text[:500]}"
                )
            return self._raise_for_errors(resp.json(), "创建部署")


class CloudflarePagesPlugin(PluginBase):
    META = PluginMeta(
        slug="cloudflare_pages",
        name="Cloudflare Pages Deploy",
        description="Generate home control panel and deploy to Cloudflare Pages. Port of update_cloudflare.sh.",
        version="1.2.0",
        category="network",
        entrypoint="app.plugins.builtin.cf_pages",
    )

    @property
    def default_config(self) -> dict[str, Any]:
        return {
            "cloudflare_api_token": "",
            "cloudflare_account_id": "",
            "project_name": "nas",
            "iface": "",
            "basic_auth_enabled": True,
            "basic_auth_user": "",
            "basic_auth_pass": "",
            "auth_mode": "worker",
            # v2 structured list; ``services_json`` stays for old configs.
            "services": [],
            "services_json": "[]",
            "state": {},
        }

    def get_config_schema(self) -> dict[str, Any]:
        return {
            "type": "object",
            "properties": {
                "cloudflare_api_token": {"type": "string", "title": "Cloudflare API Token"},
                "cloudflare_account_id": {"type": "string", "title": "Cloudflare Account ID"},
                "project_name": {"type": "string", "title": "CF Pages Project"},
                "iface": {"type": "string", "title": "IPv6 Interface (optional)"},
                "basic_auth_enabled": {"type": "boolean", "title": "Enable Basic Auth"},
                "basic_auth_user": {"type": "string", "title": "Basic Auth User"},
                "basic_auth_pass": {"type": "string", "title": "Basic Auth Password"},
                "services": {"type": "array", "title": "Services"},
                "services_json": {"type": "string", "title": "Services JSON (legacy)"},
            },
        }

    async def on_enable(self) -> None:
        logger.info("Cloudflare Pages plugin enabled")

    async def on_disable(self) -> None:
        logger.info("Cloudflare Pages plugin disabled")

    async def run(self, **kwargs: Any) -> dict[str, Any]:
        try:
            return await self._run_impl()
        except Exception as exc:
            logger.exception("Cloudflare Pages run failed")
            return {"status": "error", "deployed": False, "error": str(exc)}

    async def preview(self, **kwargs: Any) -> dict[str, Any]:
        """Render the panel exactly as a deploy would, without deploying.

        Accepts unsaved ``services`` / ``iface`` / ``ipv6`` overrides so the
        editor can show the result of edits that are not saved yet. Nothing
        is written to the config or to Cloudflare.
        """
        raw_services = kwargs.get("services")
        if raw_services is None:
            raw_services = kwargs.get("services_json")
        if raw_services is None:
            raw_services = self.config.get("services") or self.config.get("services_json")

        services = normalize_services(raw_services)
        iface = _first_str(kwargs.get("iface"), self.config.get("iface"))
        # Preview is useful even without a live IPv6: the caller may pass one
        # so the operator can see how the links will look.
        ipv6 = _first_str(kwargs.get("ipv6"), self.config.get("preview_ipv6"))
        detected = False
        if not ipv6:
            ipv6 = await _detect_ipv6(iface)
            detected = bool(ipv6)

        html_doc = _build_html(services, ipv6)
        return {
            "status": "ok",
            "ipv6": ipv6,
            "ipv6_detected": detected,
            "services": services,
            "short_links": redirect_rules(services, ipv6),
            "services_count": len([s for s in services if s.get("enabled", True) is not False]),
            "html": html_doc,
        }

    async def _run_impl(self) -> dict[str, Any]:
        token = _first_str(self.config.get("cloudflare_api_token"), self.config.get("cf_api_token"))
        account = _first_str(self.config.get("cloudflare_account_id"), self.config.get("cf_account_id"))
        project = _first_str(self.config.get("project_name"), self.config.get("cf_project"), "nas")
        iface = _first_str(self.config.get("iface"))
        basic_auth_enabled = bool(self.config.get("basic_auth_enabled", True))
        basic_auth_user = _first_str(self.config.get("basic_auth_user"), self.config.get("auth_user"))
        basic_auth_pass = _first_str(self.config.get("basic_auth_pass"), self.config.get("auth_pass"))
        auth_mode = _first_str(self.config.get("auth_mode"), "worker").lower()

        if not token or not account:
            return {"status": "failed", "deployed": False, "error": "Missing cloudflare_api_token or cloudflare_account_id"}

        services = normalize_services(self.config.get("services") or self.config.get("services_json"))
        if not services:
            return {"status": "failed", "deployed": False, "error": "No services configured"}

        current_ipv6 = await _detect_ipv6(iface)
        if not current_ipv6:
            return {"status": "failed", "deployed": False, "error": "No global IPv6 detected"}

        state = self.config.setdefault("state", {})
        previous_ipv6 = str(state.get("last_ipv6") or "")
        previous_hash = str(state.get("last_content_hash") or "")

        html_doc = _build_html(services, current_ipv6)
        redirects = redirect_rules(services, current_ipv6)
        content_hash = hashlib.sha256(
            (html_doc + "\n--redirects--\n" + "\n".join(redirects)).encode("utf-8")
        ).hexdigest()

        # Compare the *rendered output*, not just the IPv6: editing a service
        # used to be silently skipped because the address had not changed.
        if previous_hash and previous_hash == content_hash:
            return {
                "status": "skipped",
                "deployed": False,
                "reason": "content_unchanged",
                "ipv6": current_ipv6,
                "content_hash": content_hash,
                "services_count": len([x for x in services if x.get("enabled") is not False]),
            }

        def _write_deployment_files(outdir_path: str) -> None:
            """Write all deployment files to directory (synchronous)."""
            with open(os.path.join(outdir_path, "index.html"), "w", encoding="utf-8") as f:
                f.write(html_doc)
            with open(os.path.join(outdir_path, "404.html"), "w", encoding="utf-8") as f:
                f.write(
                    "<!doctype html><meta charset='utf-8'><meta name='viewport' content='width=device-width,initial-scale=1'>"
                    "<title>404</title><body><h1>404</h1><a href='/'>Back</a></body>"
                )
            with open(os.path.join(outdir_path, "_headers"), "w", encoding="utf-8") as f:
                f.write(
                    "/*\n"
                    "  X-Frame-Options: DENY\n"
                    "  X-Content-Type-Options: nosniff\n"
                    "  Referrer-Policy: strict-origin-when-cross-origin\n"
                    "  Cache-Control: no-store\n"
                )
            with open(os.path.join(outdir_path, "_redirects"), "w", encoding="utf-8") as f:
                # Short links first — Pages matches top-down, so `/<slug>` must
                # come before the catch-all or it would be swallowed by it.
                for line in redirects:
                    f.write(line + "\n")
                f.write("/*    /index.html   200\n")
            with open(os.path.join(outdir_path, "_routes.json"), "w", encoding="utf-8") as f:
                f.write('{"version": 1, "include": ["/*"], "exclude": []}')

            if basic_auth_enabled and auth_mode == "worker":
                worker = (
                    "export default {\n"
                    "  async fetch(request, env) {\n"
                    f"    const USER = {json.dumps(basic_auth_user)};\n"
                    f"    const PASS = {json.dumps(basic_auth_pass)};\n"
                    "    const auth = request.headers.get('Authorization') || '';\n"
                    "    if (!auth.startsWith('Basic ')) {\n"
                    "      return new Response('Authentication required', { status: 401, headers: { 'WWW-Authenticate': 'Basic realm=\\\"Protected\\\"' } });\n"
                    "    }\n"
                    "    try {\n"
                    "      const decoded = atob(auth.replace('Basic ', ''));\n"
                    "      const [u, p] = decoded.split(':');\n"
                    "      if (u === USER && p === PASS) return env.ASSETS.fetch(request);\n"
                    "    } catch (_) {}\n"
                    "    return new Response('Unauthorized', { status: 401, headers: { 'WWW-Authenticate': 'Basic realm=\\\"Protected\\\"' } });\n"
                    "  }\n"
                    "}\n"
                )
                with open(os.path.join(outdir_path, "_worker.js"), "w", encoding="utf-8") as f:
                    f.write(worker)

        api = _PagesApi(token, account, project)
        started = time.time()

        with tempfile.TemporaryDirectory() as outdir:
            await asyncio.to_thread(_write_deployment_files, outdir)

            # 1) Project must exist before we can ask for an upload token.
            await api.ensure_project()

            # 2) Hash everything and find out what the edge already has.
            files = await asyncio.to_thread(_collect_files, outdir)
            digests: dict[str, tuple[str, bytes]] = {}
            manifest: dict[str, str] = {}
            deployment_files: dict[str, bytes] = {}
            for name, data in files:
                if name in {"/_headers", "/_redirects", "/_routes.json", "/_worker.js"}:
                    deployment_files[name[1:]] = data
                    continue
                digest = _asset_hash(data)
                manifest[name] = digest
                # Same content under two names shares one asset — keep the
                # first content type so the upload stays a single request.
                digests.setdefault(digest, (_content_type(name), data))

            jwt = await api.upload_token()
            missing = await api.check_missing(jwt, list(digests))
            to_upload = [
                (digest, ctype, data)
                for digest, (ctype, data) in digests.items()
                if digest in missing
            ]

            # 3) Push only the missing assets, then confirm the manifest.
            if to_upload:
                await api.upload_assets(jwt, to_upload)
            await api.upsert_hashes(jwt, list(digests))

            # 4) Create the deployment itself.
            deployed = await api.create_deployment(
                manifest,
                commit_message=f"NASPilot 面板 {datetime.now().strftime('%Y-%m-%d %H:%M:%S')}",
                branch="main",
                deployment_files=deployment_files,
            )

        deploy_url = str(deployed.get("url") or "")
        if not deploy_url:
            match = PAGES_URL_RE.findall(json.dumps(deployed))
            deploy_url = match[0] if match else ""

        elapsed = time.time() - started
        state["last_run"] = datetime.utcnow().isoformat()
        state["last_ipv6"] = current_ipv6
        state["last_content_hash"] = content_hash
        state["last_deploy_url"] = deploy_url
        state["last_deployment_id"] = str(deployed.get("id") or "")

        logger.info(
            "Cloudflare Pages 部署完成: project=%s files=%d uploaded=%d url=%s",
            project, len(files), len(to_upload), deploy_url or "-",
        )

        if previous_ipv6 and previous_ipv6 != current_ipv6:
            await self.notify(
                title="🌐 IPv6 地址已变化",
                message=f"Cloudflare Pages 面板已切换到新 IPv6\n旧地址: {previous_ipv6}\n新地址: {current_ipv6}\n部署: {deploy_url or '-'}",
                level="warning",
            )

        return {
            "status": "ok",
            "deployed": True,
            "ipv6": current_ipv6,
            "previous_ipv6": previous_ipv6,
            "project_name": project,
            "services_count": len([x for x in services if x.get("enabled") is not False]),
            "content_hash": content_hash,
            "short_links": len(redirects),
            "deploy_url": deploy_url,
            "deployment_id": str(deployed.get("id") or ""),
            "files_total": len(files),
            "files_uploaded": len(to_upload),
            "files_reused": len(digests) - len(to_upload),
            "elapsed_seconds": round(elapsed, 1),
            "manager": "direct-upload",
        }
