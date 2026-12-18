/**
 * Shared types + helpers for the Cloudflare Pages service/access model.
 *
 * Mirrors `backend/app/plugins/builtin/cf_pages_access.py`. Keep the two in
 * sync — the backend normalizes whatever the editor sends, so a field this
 * file forgets simply falls back to a default instead of breaking the deploy.
 */

export type AccessKind = 'ipv6' | 'url' | 'lan' | 'path';

export interface ServiceAccess {
  kind: AccessKind;
  label: string;
  enabled: boolean;
  primary: boolean;
  // ipv6 / lan
  port?: number;
  ssl?: boolean;
  path?: string;
  // lan
  host?: string;
  // url
  url?: string;
}

export interface ServiceItem {
  id: string;
  name: string;
  group: string;
  slug: string;
  container: string;
  icon?: string;
  description?: string;
  enabled: boolean;
  access: ServiceAccess[];
}

export const ACCESS_KIND_LABELS: Record<AccessKind, string> = {
  ipv6: 'IPv6 直连',
  url: '外网域名',
  lan: '局域网',
  path: '反代路径',
};

export const ACCESS_KIND_HINTS: Record<AccessKind, string> = {
  ipv6: '部署时自动填入当次检测到的公网 IPv6，只需端口',
  url: '固定地址，可带非标端口，例如 https://emby.example.com:2053',
  lan: '固定内网 IP 或主机名，只在家里可用',
  path: '同域子路径，例如 /emby/（需要反代转发到后端）',
};

/** Docker container row as returned by `/system/docker/containers`. */
export interface DockerContainer {
  id: string;
  short_id: string;
  name: string;
  image: string;
  running: boolean;
  state: string;
  stack: string;
  ip_addresses: string[];
  ports: string[];
  published_ports?: PublishedPort[];
}

export interface PublishedPort {
  host_ip: string;
  host_port: number;
  container_port: number;
  protocol: string;
}

export function makeSlug(raw: string, fallback = 'service'): string {
  const slug = (raw || '')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug || fallback;
}

export function ensureUrlScheme(url: string): string {
  const trimmed = (url || '').trim();
  if (!trimmed) return '';
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
}

export function joinPath(path?: string): string {
  const p = (path || '').trim();
  if (!p) return '';
  return p.startsWith('/') ? p : `/${p}`;
}

/**
 * Resolve one access entry to a clickable URL.
 * Mirrors `resolve_access_url()` so the editor preview matches the deployed page.
 */
export function resolveAccessUrl(access: ServiceAccess, ipv6: string): string {
  switch (access.kind) {
    case 'url':
      return access.url || '';
    case 'path':
      return joinPath(access.path) || '/';
    case 'lan': {
      if (!access.host) return '';
      const proto = access.ssl ? 'https' : 'http';
      const netloc = access.port ? `${access.host}:${access.port}` : access.host;
      return `${proto}://${netloc}${joinPath(access.path)}`;
    }
    case 'ipv6':
    default:
      if (!ipv6 || !access.port) return '';
      return `${access.ssl ? 'https' : 'http'}://[${ipv6}]:${access.port}${joinPath(access.path)}`;
  }
}

/** TCP ports worth offering for a container, de-duplicated and sorted. */
export function tcpPortsOf(container?: DockerContainer | null): number[] {
  if (!container) return [];
  const rows = container.published_ports || [];
  const fromStructured = rows
    .filter((p) => (p.protocol || 'tcp') === 'tcp' && p.host_port)
    .map((p) => p.host_port);
  // Fallback for an older backend that only ships the display strings.
  const fromStrings = (container.ports || [])
    .map((s) => /^[^:]*:(\d+)->/.exec(s)?.[1])
    .filter((v): v is string => Boolean(v))
    .map((v) => Number(v));
  return Array.from(new Set([...fromStructured, ...fromStrings])).sort((a, b) => a - b);
}

/** Best-guess default port for a newly added service. */
export function defaultPortFor(container?: DockerContainer | null): number {
  const ports = tcpPortsOf(container);
  if (ports.length) return ports[0];
  return 80;
}

/** Largest set of useful defaults so a new service is usable immediately. */
export function makeDefaultService(partial: Partial<ServiceItem> = {}): ServiceItem {
  const name = partial.name || '新服务';
  const port = partial.access?.[0]?.port ?? 80;
  return {
    id: partial.id || makeSlug(name),
    name,
    group: partial.group || '其他',
    slug: partial.slug || makeSlug(partial.id || name),
    container: partial.container || '',
    icon: partial.icon || '',
    description: partial.description || '',
    enabled: partial.enabled ?? true,
    access: partial.access || [
      { kind: 'ipv6', label: ACCESS_KIND_LABELS.ipv6, enabled: true, primary: true, port, ssl: false, path: '' },
    ],
  };
}

/** Convert any legacy stored shape into the v2 list (client-side mirror). */
export function normalizeServices(raw: unknown): ServiceItem[] {
  let value: any = raw;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value || '[]');
    } catch {
      return [];
    }
  }
  if (value && !Array.isArray(value) && Array.isArray(value.services)) {
    value = value.services;
  }
  if (value && !Array.isArray(value) && typeof value === 'object') {
    value = Object.entries(value as Record<string, string>).map(([k, v]) => ({ name: k, url: v }));
  }
  if (!Array.isArray(value)) return [];

  const used = new Set<string>();
  return value
    .filter((item: any) => item && typeof item === 'object')
    .map((item: any, index: number) => {
      const name = String(item.name || item.title || `Service ${index + 1}`);
      let id = String(item.id || makeSlug(name, `svc${index + 1}`));
      const base = id;
      let n = 2;
      while (used.has(id)) {
        id = `${base}-${n}`;
        n += 1;
      }
      used.add(id);

      let access: ServiceAccess[] = Array.isArray(item.access) ? item.access : [];
      if (!access.length) {
        const explicit = String(item.url || '').trim();
        const port = Number(item.port) || 0;
        if (explicit) {
          access = [{ kind: 'url', label: ACCESS_KIND_LABELS.url, enabled: true, primary: true, url: ensureUrlScheme(explicit) }];
        } else if (port) {
          access = [{
            kind: 'ipv6',
            label: ACCESS_KIND_LABELS.ipv6,
            enabled: true,
            primary: true,
            port,
            ssl: Boolean(item.ssl),
            path: joinPath(item.path),
          }];
        }
      }

      const normalizedAccess = access.map((a: any) => {
        const kind: AccessKind = ['ipv6', 'url', 'lan', 'path'].includes(a?.kind) ? a.kind : 'ipv6';
        return {
          kind,
          label: String(a?.label || ACCESS_KIND_LABELS[kind]),
          enabled: a?.enabled !== false,
          primary: Boolean(a?.primary),
          port: a?.port !== undefined ? Number(a.port) || 0 : undefined,
          ssl: Boolean(a?.ssl),
          path: a?.path !== undefined ? String(a.path) : undefined,
          host: a?.host !== undefined ? String(a.host) : undefined,
          url: a?.url !== undefined ? ensureUrlScheme(String(a.url)) : undefined,
        } as ServiceAccess;
      });

      const enabledAccess = normalizedAccess.filter((a) => a.enabled);
      if (!normalizedAccess.some((a) => a.primary && a.enabled) && enabledAccess.length) {
        enabledAccess[0].primary = true;
      }

      return {
        id,
        name,
        group: String(item.group || '其他'),
        slug: makeSlug(String(item.slug || id), id),
        container: String(item.container || ''),
        icon: String(item.icon || ''),
        description: String(item.description || ''),
        enabled: item.enabled !== false,
        access: normalizedAccess,
      };
    });
}
