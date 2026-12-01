import { useState } from 'react';
import { Alert, Typography } from 'antd';
import PluginConfigForm from '../components/PluginConfigForm';
import LogViewer from '../components/LogViewer';
import ServiceAccessEditor, { normalizeServiceList } from '../components/ServiceAccessEditor';
import type { ServiceSpec } from '../components/ServiceAccessEditor';
import type { PluginField } from '../components/PluginConfigForm';
import api from '../utils/api';

const { Text } = Typography;

const DEFAULT_SERVICES: ServiceSpec[] = [
  {
    id: 'dsm',
    name: 'DSM',
    group: 'NAS 管理',
    enabled: true,
    access: [
      { kind: 'ipv6', label: 'IPv6', port: 5000, ssl: false, path: '', enabled: true, primary: true },
    ],
  },
  {
    id: 'emby',
    name: 'Emby',
    group: '媒体服务',
    container: 'emby',
    enabled: true,
    access: [
      { kind: 'ipv6', label: 'IPv6', port: 8098, ssl: false, path: '', enabled: true, primary: true },
      { kind: 'url', label: '外网', url: 'https://emby.protal.cc.cd:2053', enabled: true },
    ],
  },
  {
    id: 'moviepilot',
    name: 'MoviePilot',
    group: '下载影音',
    container: 'moviepilot',
    enabled: true,
    access: [
      { kind: 'ipv6', label: 'IPv6', port: 3002, ssl: false, path: '', enabled: true, primary: true },
      { kind: 'url', label: '外网', url: 'https://moviepilot.protal.cc.cd:2053', enabled: true },
    ],
  },
];

/** Legacy JSON/text shapes → structured services, for one-time migration. */
function toServices(raw: unknown): ServiceSpec[] | undefined {
  if (Array.isArray(raw)) {
    // Upgrade pre-v2 rows (single `port`/`url`) into explicit accesses so the
    // first save writes the new shape instead of preserving legacy fields.
    return raw.length ? normalizeServiceList(raw) : undefined;
  }
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed.length ? normalizeServiceList(parsed) : undefined;
      if (parsed && typeof parsed === 'object') {
        const mapped = Object.entries(parsed as Record<string, string>).map(([name, url]) => ({
          name,
          group: '服务',
          enabled: true,
          access: [{ kind: 'url' as const, label: '外网', url: String(url), enabled: true, primary: true }],
        }));
        return mapped.length ? mapped : undefined;
      }
    } catch {
      return undefined;
    }
  }
  return undefined;
}

const FIELDS: PluginField[] = [
  { key: 'cloudflare_api_token', label: 'Cloudflare API Token', type: 'password', required: true, help: '需要 Pages:Edit 权限' },
  { key: 'cloudflare_account_id', label: 'Cloudflare Account ID', type: 'string', required: true },
  { key: 'project_name', label: 'CF Pages 项目名', type: 'string', default: 'nas', required: true },
  { key: 'iface', label: 'IPv6 网卡名', type: 'string', placeholder: 'eth0', help: '留空自动检测全局 IPv6' },
  { key: 'basic_auth_enabled', label: '启用 Basic Auth', type: 'boolean', default: true },
  { key: 'basic_auth_user', label: 'Basic Auth 用户名', type: 'string' },
  { key: 'basic_auth_pass', label: 'Basic Auth 密码', type: 'password' },
];

export default function CloudflarePages() {
  const [running, setRunning] = useState(false);
  const [runResult, setRunResult] = useState<any>(null);
  const [instance, setInstance] = useState<any>(null);
  const [pluginId, setPluginId] = useState<number | null>(null);

  const previewPanel = async (services: ServiceSpec[], ipv6?: string) => {
    if (!pluginId) throw new Error('插件未加载，请刷新页面');
    const res = await api.post(`/plugins/${pluginId}/preview`, { services, ipv6 }, { timeout: 30000 });
    return res.data as { html: string; ipv6?: string; short_links?: string[] };
  };

  // Structured list wins; legacy services_json only seeds it when empty, so an
  // untouched config still shows its existing services after upgrade.
  const fields: PluginField[] = [
    ...FIELDS,
    {
      key: 'services',
      label: '',
      type: 'custom',
      render: () => <ServiceAccessEditor preview={previewPanel} />,
      resolveDefault: (config) =>
        toServices(config.services) ??
        toServices(config.services_json) ??
        DEFAULT_SERVICES,
    },
  ];

  const handleRun = async () => {
    if (!instance?.config?.cloudflare_api_token || !instance?.config?.cloudflare_account_id) {
      alert('请先配置 Cloudflare API Token 和 Account ID，然后保存');
      return;
    }

    setRunning(true);
    setRunResult(null);
    try {
      const pluginsRes = await api.get('/plugins');
      const p = (pluginsRes.data as any[]).find((x: any) => x.slug === 'cloudflare_pages');
      if (!p) return;
      setPluginId(p.id);
      const res = await api.post(`/plugins/${p.id}/run`, null, { timeout: 600000 });
      setRunResult(res.data?.result);
    } catch {
      // message already handled by global interceptor and PluginConfigForm logs
    } finally {
      setRunning(false);
    }
  };

  const onInstanceLoad = (inst: any) => {
    setInstance(inst);
    if (inst?.plugin_id) setPluginId(inst.plugin_id);
  };

  const configured = !!(instance?.config?.cloudflare_api_token && instance?.config?.cloudflare_account_id);

  return (
    <>
      {instance && !configured && (
        <Alert
          message="未配置"
          description="请先填入 Cloudflare API Token 和 Account ID，然后点击保存"
          type="warning"
          showIcon
          style={{ marginBottom: 16 }}
        />
      )}
      <PluginConfigForm
        slug="cloudflare_pages"
        title="Cloudflare Pages 发布"
        description="检测 IPv6 变化后生成 NAS 控制面板并部署到 Cloudflare Pages。每个服务可配置多个访问入口（IPv6 / 固定网址 / 局域网 / 反代路径）。"
        fields={fields}
        onRun={handleRun}
        running={running}
        runResult={runResult}
        resultRenderer={(r) => (
          <div>
            {r?.deploy_url && (
              <Alert
                type="success"
                showIcon
                style={{ marginBottom: 12 }}
                message="部署成功"
                description={
                  <a href={r.deploy_url} target="_blank" rel="noopener noreferrer">
                    {r.deploy_url}
                  </a>
                }
              />
            )}
            <pre style={{ fontSize: 12, maxHeight: 320, overflow: 'auto' }}>
              {JSON.stringify({ ...r, html: undefined }, null, 2)}
            </pre>
          </div>
        )}
        onInstanceLoad={onInstanceLoad}
      />
      <div style={{ marginTop: 16 }}>
        <Text type="secondary" style={{ fontSize: 12 }}>
          部署以「渲染结果哈希」判断是否需要重新发布：改了服务或入口后再次运行即可生效。
        </Text>
        <LogViewer source="cloudflare_pages" maxHeight={300} placeholder="等待运行..." collapsible defaultOpen={false} label="运行日志" />
      </div>
    </>
  );
}
