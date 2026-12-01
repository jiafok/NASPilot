import { useEffect, useState } from 'react';
import {
  Alert,
  Button,
  Card,
  Divider,
  Empty,
  Input,
  InputNumber,
  Modal,
  Popconfirm,
  Select,
  Space,
  Switch,
  Table,
  Tag,
  Tooltip,
  Typography,
  message,
} from 'antd';
import {
  AppstoreAddOutlined,
  CopyOutlined,
  DeleteOutlined,
  EyeOutlined,
  PlusOutlined,
  SyncOutlined,
} from '@ant-design/icons';
import api from '../utils/api';

const { Text, Paragraph } = Typography;

/** How a service can be opened. Kept in sync with backend cf_pages_access. */
export type AccessKind = 'ipv6' | 'url' | 'lan' | 'path';

export interface AccessSpec {
  kind: AccessKind;
  label?: string;
  enabled?: boolean;
  primary?: boolean;
  /** ipv6 / lan */
  port?: number;
  ssl?: boolean;
  path?: string;
  /** url */
  url?: string;
  /** lan */
  host?: string;
}

export interface ServiceSpec {
  id?: string;
  name: string;
  group?: string;
  container?: string;
  description?: string;
  enabled?: boolean;
  access: AccessSpec[];
}

interface PublishedPort {
  host_ip: string;
  host_port: number;
  container_port: number;
  protocol: string;
}

interface ContainerItem {
  id: string;
  name: string;
  image: string;
  state: string;
  running: boolean;
  stack: string;
  ports: string[];
  published_ports?: PublishedPort[];
  ip_addresses: string[];
}

interface PreviewResult {
  html: string;
  ipv6?: string;
  short_links?: string[];
  /** True when `ipv6` is a placeholder, not the real address. */
  sample?: boolean;
}

interface Props {
  value?: ServiceSpec[];
  onChange?: (value: ServiceSpec[]) => void;
  preview?: (services: ServiceSpec[], ipv6?: string) => Promise<PreviewResult>;
}

const KIND_META: Record<AccessKind, { label: string; color: string; hint: string }> = {
  ipv6: { label: 'IPv6 直连', color: 'green', hint: '部署时自动写入当前公网 IPv6' },
  url: { label: '固定网址', color: 'blue', hint: '域名或 CDN 地址，可带非标准端口' },
  lan: { label: '局域网', color: 'orange', hint: '固定内网 IP / 主机名，在家使用' },
  path: { label: '反代路径', color: 'purple', hint: '与面板同域的 /xxx 子路径' },
};

function slugify(raw: string): string {
  const s = (raw || '')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return s;
}

/** Ensure exactly one enabled access is primary (backend does the same). */
function normalizePrimary(access: AccessSpec[]): AccessSpec[] {
  const enabled = access.filter((a) => a.enabled !== false);
  const current = access.findIndex((a) => a.primary && a.enabled !== false);
  const primaryIdx = current >= 0 ? current : access.indexOf(enabled[0] ?? ({} as AccessSpec));
  return access.map((a, i) => ({ ...a, primary: i === primaryIdx && a.enabled !== false }));
}

function describeAccess(access: AccessSpec): string {
  switch (access.kind) {
    case 'url':
      return access.url || '未填写网址';
    case 'lan':
      return `${access.ssl ? 'https' : 'http'}://${access.host || '?'}${access.port ? `:${access.port}` : ''}${access.path || ''}`;
    case 'path':
      return access.path || '未填写路径';
    default:
      return `[你的 IPv6]${access.port ? `:${access.port}` : ''}${access.path || ''}`;
  }
}

function newAccess(kind: AccessKind): AccessSpec {
  const base: AccessSpec = { kind, enabled: true, label: KIND_META[kind].label, primary: false };
  if (kind === 'url') return { ...base, url: 'https://' };
  if (kind === 'lan') return { ...base, host: '', port: 80, ssl: false, path: '' };
  if (kind === 'path') return { ...base, path: '/' };
  return { ...base, port: 80, ssl: false, path: '' };
}

/** Placeholder used only for previews when no global IPv6 is detected. */
const SAMPLE_IPV6 = '2408:8207:1234:5678:9abc:def0:1111:2222';

/** Pre-v2 services stored a single address as `port` / `url` / `ssl` / `path`. */
function legacyAccess(s: Record<string, unknown>): AccessSpec[] {
  const url = typeof s.url === 'string' ? s.url : '';
  const port = typeof s.port === 'number' ? s.port : Number(s.port) || 0;
  if (url) return [{ kind: 'url', label: '外网', url, enabled: true, primary: true }];
  if (port) {
    return [
      {
        kind: 'ipv6',
        label: 'IPv6',
        port,
        ssl: Boolean(s.ssl),
        path: typeof s.path === 'string' ? s.path : '',
        enabled: true,
        primary: true,
      },
    ];
  }
  return [];
}

/**
 * Normalise any service list into the v2 shape (one service, N accesses).
 *
 * Exported so callers can migrate a legacy config *before* it reaches the
 * form, which means saving an old configuration upgrades it instead of
 * silently keeping the pre-v2 single-address fields.
 */
export function normalizeServiceList(raw: unknown): ServiceSpec[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((s): s is Record<string, unknown> => !!s && typeof s === 'object')
    .map((s) => {
      // Drop the pre-v2 single-address fields so the saved document has one
      // source of truth (`access`); otherwise a stale `port` lingers next to
      // the migrated entry and the next reader has to guess which one wins.
      const { port: _port, url: _url, ssl: _ssl, path: _path, ...rest } = s;
      const access =
        Array.isArray(rest.access) && (rest.access as unknown[]).length > 0
          ? (rest.access as AccessSpec[])
          : legacyAccess(s);
      return { ...(rest as unknown as ServiceSpec), access };
    });
}

export default function ServiceAccessEditor({ value, onChange, preview }: Props) {
  // Defensive: legacy or hand-edited configs may omit `access` (or hold a
  // non-array value); normalise so the render below can never crash. Pre-v2
  // rows stored a single address in `port` / `url`, so migrate those too.
  const services: ServiceSpec[] = normalizeServiceList(value);

  const [containers, setContainers] = useState<ContainerItem[]>([]);
  const [containersError, setContainersError] = useState('');
  const [loadingContainers, setLoadingContainers] = useState(false);

  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickedNames, setPickedNames] = useState<string[]>([]);
  const [portChoice, setPortChoice] = useState<Record<string, number | undefined>>({});

  const [previewOpen, setPreviewOpen] = useState(false);
  const [previewBusy, setPreviewBusy] = useState(false);
  const [previewData, setPreviewData] = useState<PreviewResult | null>(null);

  const [jsonOpen, setJsonOpen] = useState(false);
  const [jsonText, setJsonText] = useState('');

  const emit = (next: ServiceSpec[]) => onChange?.(next);

  const loadContainers = async () => {
    setLoadingContainers(true);
    setContainersError('');
    try {
      const res = await api.get('/system/docker/containers', { params: { all: true } });
      setContainers(Array.isArray(res.data) ? (res.data as ContainerItem[]) : []);
    } catch (err: any) {
      setContainers([]);
      setContainersError(
        err?.response?.data?.detail ||
          '无法读取 Docker 容器列表（容器可能未挂载 docker.sock），请手动添加服务。',
      );
    } finally {
      setLoadingContainers(false);
    }
  };

  useEffect(() => {
    loadContainers();
  }, []);

  // ── service mutation ──────────────────────────────────────────────
  const updateService = (idx: number, patch: Partial<ServiceSpec>) => {
    emit(services.map((s, i) => (i === idx ? { ...s, ...patch } : s)));
  };

  const removeService = (idx: number) => {
    emit(services.filter((_, i) => i !== idx));
  };

  const updateAccess = (sIdx: number, aIdx: number, patch: Partial<AccessSpec>) => {
    const next = services.map((s, i) => {
      if (i !== sIdx) return s;
      const access = s.access.map((a, j) => (j === aIdx ? { ...a, ...patch } : a));
      return { ...s, access: normalizePrimary(access) };
    });
    emit(next);
  };

  const addAccess = (sIdx: number, kind: AccessKind) => {
    const next = services.map((s, i) =>
      i === sIdx ? { ...s, access: normalizePrimary([...s.access, newAccess(kind)]) } : s,
    );
    emit(next);
  };

  const removeAccess = (sIdx: number, aIdx: number) => {
    const next = services.map((s, i) => {
      if (i !== sIdx) return s;
      return { ...s, access: normalizePrimary(s.access.filter((_, j) => j !== aIdx)) };
    });
    emit(next);
  };

  const setPrimary = (sIdx: number, aIdx: number) => {
    const next = services.map((s, i) => {
      if (i !== sIdx) return s;
      return { ...s, access: s.access.map((a, j) => ({ ...a, primary: j === aIdx })) };
    });
    emit(next);
  };

  // ── add from containers ───────────────────────────────────────────
  const openPicker = () => {
    setPickedNames([]);
    setPortChoice({});
    setPickerOpen(true);
    if (containers.length === 0) loadContainers();
  };

  const portsOf = (c: ContainerItem): PublishedPort[] =>
    (c.published_ports || []).filter((p) => p.protocol === 'tcp');

  const defaultPort = (c: ContainerItem): number | undefined => {
    const tcp = portsOf(c);
    if (tcp.length === 0) return undefined;
    return tcp.reduce((min, p) => (p.host_port < min ? p.host_port : min), tcp[0].host_port);
  };

  const togglePick = (name: string) => {
    setPickedNames((prev) => {
      if (prev.includes(name)) return prev.filter((x) => x !== name);
      const c = containers.find((x) => x.name === name);
      if (c) setPortChoice((p) => ({ ...p, [name]: p[name] ?? defaultPort(c) }));
      return [...prev, name];
    });
  };

  const confirmPicker = () => {
    if (pickedNames.length === 0) {
      message.warning('请先勾选容器');
      return;
    }
    const added: ServiceSpec[] = pickedNames.map((name) => {
      const c = containers.find((x) => x.name === name);
      const port = portChoice[name] ?? (c ? defaultPort(c) : undefined);
      return {
        id: slugify(name) || undefined,
        name,
        // A compose project name is a poor group label (one group per
        // container); keep a stable default and let the user rename it.
        group: '容器服务',
        container: name,
        enabled: true,
        access: [
          {
            kind: 'ipv6',
            label: KIND_META.ipv6.label,
            port: port ?? 0,
            ssl: false,
            path: '',
            enabled: true,
            primary: true,
          },
        ],
      };
    });
    emit([...services, ...added]);
    setPickerOpen(false);
    message.success(`已添加 ${added.length} 个服务`);
  };

  // ── sync ports from running containers ────────────────────────────
  const syncPorts = async () => {
    let list = containers;
    if (list.length === 0) {
      try {
        const res = await api.get('/system/docker/containers', { params: { all: true } });
        list = Array.isArray(res.data) ? (res.data as ContainerItem[]) : [];
        setContainers(list);
      } catch {
        message.error('无法读取容器列表，同步失败');
        return;
      }
    }
    let changed = 0;
    const next = services.map((s) => {
      if (!s.container) return s;
      const c = list.find((x) => x.name === s.container);
      if (!c) return s;
      const dport = defaultPort(c);
      if (!dport) return s;
      const access = s.access.map((a) => {
        if (a.kind !== 'ipv6' || a.port === dport) return a;
        if (a.port && portsOf(c).some((p) => p.host_port === a.port)) return a;
        changed += 1;
        return { ...a, port: dport };
      });
      return { ...s, access };
    });
    if (changed === 0) {
      message.info('端口已是最新，无需同步');
      return;
    }
    emit(next);
    message.success(`已更新 ${changed} 个 IPv6 入口端口`);
  };

  // ── preview ───────────────────────────────────────────────────────
  const doPreview = async () => {
    if (!preview) return;
    setPreviewBusy(true);
    setPreviewData(null);
    setPreviewOpen(true);
    try {
      let data = await preview(services);
      // Without a detected global IPv6 every IPv6 entry resolves to "" and the
      // preview looks broken. Re-render with a clearly-labelled sample address
      // so the operator can still check layout and labels.
      if (!data.ipv6) {
        data = await preview(services, SAMPLE_IPV6);
        data = { ...data, sample: true };
      }
      setPreviewData(data);
    } catch (err: any) {
      message.error(err?.response?.data?.detail || '预览失败');
      setPreviewOpen(false);
    } finally {
      setPreviewBusy(false);
    }
  };

  // ── json escape hatch ─────────────────────────────────────────────
  const openJson = () => {
    setJsonText(JSON.stringify(services, null, 2));
    setJsonOpen(true);
  };

  const applyJson = () => {
    try {
      const parsed = JSON.parse(jsonText);
      if (!Array.isArray(parsed)) {
        message.error('顶层必须是数组');
        return;
      }
      emit(parsed as ServiceSpec[]);
      setJsonOpen(false);
      message.success('已导入（记得保存配置）');
    } catch (err: any) {
      message.error(`JSON 解析失败: ${err?.message || err}`);
    }
  };

  const pickerColumns = [
    { title: '容器', dataIndex: 'name', key: 'name' },
    { title: '镜像', dataIndex: 'image', key: 'image', ellipsis: true },
    {
      title: '状态',
      dataIndex: 'state',
      key: 'state',
      width: 100,
      render: (v: string) => <Tag color={v === 'running' ? 'green' : 'default'}>{v}</Tag>,
    },
    {
      title: '端口',
      key: 'port',
      width: 220,
      render: (_: unknown, c: ContainerItem) => {
        if (!pickedNames.includes(c.name)) {
          const d = defaultPort(c);
          return d ? <Text type="secondary">默认 {d}</Text> : <Text type="secondary">无发布端口</Text>;
        }
        const tcp = portsOf(c);
        if (tcp.length === 0) {
          return (
            <InputNumber
              min={0}
              max={65535}
              placeholder="手动填端口"
              value={portChoice[c.name]}
              onChange={(v) => setPortChoice((p) => ({ ...p, [c.name]: v ?? undefined }))}
              style={{ width: 150 }}
            />
          );
        }
        return (
          <Select
            style={{ width: 190 }}
            value={portChoice[c.name] ?? defaultPort(c)}
            onChange={(v) => setPortChoice((p) => ({ ...p, [c.name]: v }))}
            options={tcp.map((p) => ({
              value: p.host_port,
              label: `${p.host_port} → ${p.container_port}/${p.protocol}`,
            }))}
          />
        );
      },
    },
  ];

  return (
    <Card
      size="small"
      title="服务与访问入口"
      style={{ marginBottom: 16 }}
      extra={
        <Space wrap>
          <Button size="small" icon={<AppstoreAddOutlined />} onClick={openPicker}>
            从容器添加
          </Button>
          <Button size="small" icon={<SyncOutlined />} onClick={syncPorts}>
            同步端口
          </Button>
          <Button
            size="small"
            icon={<PlusOutlined />}
            onClick={() =>
              emit([
                ...services,
                {
                  name: `服务 ${services.length + 1}`,
                  group: '其他',
                  enabled: true,
                  access: [{ ...newAccess('ipv6'), primary: true }],
                },
              ])
            }
          >
            手动添加
          </Button>
          {preview && (
            <Button size="small" icon={<EyeOutlined />} onClick={doPreview}>
              预览
            </Button>
          )}
          <Button size="small" icon={<CopyOutlined />} onClick={openJson}>
            JSON
          </Button>
        </Space>
      }
    >
      {containersError && (
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: 12 }}
          message="容器列表不可用"
          description={containersError}
        />
      )}

      {services.length === 0 ? (
        <Empty description="还没有服务，点「从容器添加」或「手动添加」开始" />
      ) : (
        <Space direction="vertical" size={12} style={{ width: '100%' }}>
          {services.map((svc, sIdx) => (
            <Card
              key={svc.id || sIdx}
              size="small"
              style={{ background: 'rgba(0,0,0,0.02)' }}
              title={
                <Space wrap>
                  <Tag color={svc.enabled === false ? 'default' : 'green'}>
                    {svc.enabled === false ? '停用' : '启用'}
                  </Tag>
                  <Text strong>{svc.name || '未命名'}</Text>
                  {svc.container && <Tag color="blue">{svc.container}</Tag>}
                  <Tag>{svc.group || '其他'}</Tag>
                </Space>
              }
              extra={
                <Space>
                  <Tooltip title="启用 / 停用">
                    <Switch
                      size="small"
                      checked={svc.enabled !== false}
                      onChange={(v) => updateService(sIdx, { enabled: v })}
                    />
                  </Tooltip>
                  <Popconfirm title="删除这个服务？" onConfirm={() => removeService(sIdx)}>
                    <Button size="small" danger icon={<DeleteOutlined />} />
                  </Popconfirm>
                </Space>
              }
            >
              <Space wrap size={8} style={{ marginBottom: 10 }}>
                <Input
                  addonBefore="名称"
                  value={svc.name}
                  onChange={(e) => updateService(sIdx, { name: e.target.value })}
                  style={{ width: 220 }}
                />
                <Input
                  addonBefore="分组"
                  value={svc.group}
                  onChange={(e) => updateService(sIdx, { group: e.target.value })}
                  style={{ width: 180 }}
                />
                <Select
                  style={{ width: 200 }}
                  placeholder="绑定容器（可选）"
                  allowClear
                  showSearch
                  value={svc.container || undefined}
                  onChange={(v) => updateService(sIdx, { container: v || '' })}
                  options={containers.map((c) => ({ value: c.name, label: c.name }))}
                />
                <Input
                  addonBefore="slug"
                  placeholder="短链"
                  value={svc.id}
                  onChange={(e) => updateService(sIdx, { id: slugify(e.target.value) })}
                  style={{ width: 170 }}
                />
              </Space>

              <Divider style={{ margin: '6px 0 10px' }}>
                <Text type="secondary" style={{ fontSize: 12 }}>
                  访问入口
                </Text>
              </Divider>

              <Space direction="vertical" size={8} style={{ width: '100%' }}>
                {svc.access.map((a, aIdx) => (
                  <Space key={aIdx} wrap align="center">
                    <Select
                      size="small"
                      value={a.kind}
                      style={{ width: 120 }}
                      onChange={(v) => updateAccess(sIdx, aIdx, { ...newAccess(v as AccessKind), label: KIND_META[v as AccessKind].label })}
                      options={(Object.keys(KIND_META) as AccessKind[]).map((k) => ({
                        value: k,
                        label: KIND_META[k].label,
                      }))}
                    />

                    {a.kind === 'url' && (
                      <Input
                        size="small"
                        style={{ width: 340 }}
                        placeholder="https://emby.example.com:2053"
                        value={a.url}
                        onChange={(e) => updateAccess(sIdx, aIdx, { url: e.target.value })}
                      />
                    )}

                    {(a.kind === 'ipv6' || a.kind === 'lan') && (
                      <>
                        {a.kind === 'lan' && (
                          <Input
                            size="small"
                            style={{ width: 160 }}
                            placeholder="192.168.1.10"
                            value={a.host}
                            onChange={(e) => updateAccess(sIdx, aIdx, { host: e.target.value })}
                          />
                        )}
                        <InputNumber
                          size="small"
                          min={0}
                          max={65535}
                          placeholder="端口"
                          value={a.port}
                          onChange={(v) => updateAccess(sIdx, aIdx, { port: v ?? 0 })}
                          style={{ width: 100 }}
                        />
                        <Select
                          size="small"
                          style={{ width: 90 }}
                          value={a.ssl ? 'https' : 'http'}
                          onChange={(v) => updateAccess(sIdx, aIdx, { ssl: v === 'https' })}
                          options={[
                            { value: 'http', label: 'http' },
                            { value: 'https', label: 'https' },
                          ]}
                        />
                      </>
                    )}

                    {(a.kind === 'ipv6' || a.kind === 'lan' || a.kind === 'path') && (
                      <Input
                        size="small"
                        style={{ width: 130 }}
                        placeholder="/path"
                        value={a.path}
                        onChange={(e) => updateAccess(sIdx, aIdx, { path: e.target.value })}
                      />
                    )}

                    <Input
                      size="small"
                      style={{ width: 110 }}
                      placeholder="标签"
                      value={a.label}
                      onChange={(e) => updateAccess(sIdx, aIdx, { label: e.target.value })}
                    />

                    <Tooltip title="设为默认打开方式">
                      <Button
                        size="small"
                        type={a.primary ? 'primary' : 'default'}
                        onClick={() => setPrimary(sIdx, aIdx)}
                      >
                        {a.primary ? '默认' : '设为默认'}
                      </Button>
                    </Tooltip>

                    <Tooltip title={a.enabled === false ? '已停用' : '启用中'}>
                      <Switch
                        size="small"
                        checked={a.enabled !== false}
                        onChange={(v) => updateAccess(sIdx, aIdx, { enabled: v })}
                      />
                    </Tooltip>

                    <Button size="small" danger icon={<DeleteOutlined />} onClick={() => removeAccess(sIdx, aIdx)} />

                    <Text type="secondary" style={{ fontSize: 11 }}>
                      {describeAccess(a)}
                    </Text>
                  </Space>
                ))}

                <Space size={4} wrap>
                  {(Object.keys(KIND_META) as AccessKind[]).map((k) => (
                    <Button
                      key={k}
                      size="small"
                      type="dashed"
                      icon={<PlusOutlined />}
                      onClick={() => addAccess(sIdx, k)}
                    >
                      {KIND_META[k].label}
                    </Button>
                  ))}
                </Space>
              </Space>
            </Card>
          ))}
        </Space>
      )}

      <Paragraph type="secondary" style={{ fontSize: 12, marginTop: 12, marginBottom: 0 }}>
        IPv6 入口会在每次部署时自动替换成当前公网地址；固定网址（如
        <Text code>https://emby.protal.cc.cd:2053</Text>）保持不变。每个服务的 slug 会生成
        <Text code>/slug</Text> 短链，指向默认入口。
      </Paragraph>

      {/* ── container picker ── */}
      <Modal
        title="从容器添加服务"
        open={pickerOpen}
        onCancel={() => setPickerOpen(false)}
        onOk={confirmPicker}
        okText={`添加 ${pickedNames.length || ''}`}
        width={860}
      >
        {containersError && (
          <Alert type="warning" showIcon style={{ marginBottom: 12 }} message={containersError} />
        )}
        <Table
          size="small"
          rowKey="name"
          loading={loadingContainers}
          dataSource={containers}
          columns={pickerColumns}
          pagination={{ pageSize: 8, showSizeChanger: false }}
          rowSelection={{
            selectedRowKeys: pickedNames,
            onChange: (keys) => {
              const names = keys.map(String);
              setPickedNames(names);
              const next: Record<string, number | undefined> = {};
              names.forEach((n) => {
                const c = containers.find((x) => x.name === n);
                next[n] = portChoice[n] ?? (c ? defaultPort(c) : undefined);
              });
              setPortChoice(next);
            },
          }}
          onRow={(c) => ({ onClick: () => togglePick(c.name), style: { cursor: 'pointer' } })}
        />
        <Text type="secondary" style={{ fontSize: 12 }}>
          未发布端口的容器（例如 host 网络）需要手动填写端口。
        </Text>
      </Modal>

      {/* ── preview ── */}
      <Modal
        title={`面板预览${previewData?.ipv6 ? ` — IPv6 ${previewData.ipv6}` : ''}`}
        open={previewOpen}
        onCancel={() => setPreviewOpen(false)}
        footer={<Button onClick={() => setPreviewOpen(false)}>关闭</Button>}
        width={1000}
        styles={{ body: { padding: 0 } }}
      >
        {previewBusy ? (
          <div style={{ padding: 40, textAlign: 'center' }}>
            <Text type="secondary">正在渲染预览…</Text>
          </div>
        ) : previewData ? (
          <>
            {previewData.sample && (
              <Alert
                type="info"
                showIcon
                style={{ margin: 12 }}
                message="以下为示例预览"
                description={`当前未检测到公网 IPv6，IPv6 入口使用示例地址 ${SAMPLE_IPV6} 渲染；真实部署时会替换成你的实际地址。`}
              />
            )}
            <iframe
              title="panel-preview"
              srcDoc={previewData.html}
              style={{ width: '100%', height: 560, border: 0, display: 'block' }}
              sandbox=""
            />
            {!!previewData.short_links?.length && (
              <div style={{ padding: '8px 12px' }}>
                <Text type="secondary" style={{ fontSize: 12 }}>
                  短链：{previewData.short_links.join('  |  ')}
                </Text>
              </div>
            )}
          </>
        ) : null}
      </Modal>

      {/* ── json escape hatch ── */}
      <Modal
        title="高级：服务 JSON"
        open={jsonOpen}
        onCancel={() => setJsonOpen(false)}
        onOk={applyJson}
        okText="导入到编辑器"
        width={760}
      >
        <Alert
          type="info"
          showIcon
          style={{ marginBottom: 12 }}
          message="导入后会替换当前列表，需再点「Save Configuration」才会保存。"
        />
        <Input.TextArea
          rows={16}
          value={jsonText}
          onChange={(e) => setJsonText(e.target.value)}
          style={{ fontFamily: 'monospace', fontSize: 12 }}
        />
      </Modal>
    </Card>
  );
}
