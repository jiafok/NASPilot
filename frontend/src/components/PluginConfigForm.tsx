import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Form, Input, Select, Switch, InputNumber, Button, Card, Space, Typography, message, Tag, Divider, Table, Collapse, Grid, List } from 'antd';
import { SaveOutlined, PlayCircleOutlined, ReloadOutlined, ClockCircleOutlined, SettingOutlined, FileTextOutlined } from '@ant-design/icons';
import { useNavigate } from 'react-router-dom';
import api from '../utils/api';

const { Title, Paragraph } = Typography;

export interface PluginField {
  key: string;
  label: string;
  type: 'string' | 'number' | 'boolean' | 'select' | 'password' | 'textarea' | 'object' | 'array' | 'custom';
  default?: any;
  placeholder?: string;
  help?: string;
  options?: { label: string; value: any }[];
  fields?: PluginField[];
  required?: boolean;
  autoSize?: boolean;
  /** For type:'custom' — returns a controlled element; Form.Item injects value/onChange. */
  render?: () => React.ReactNode;
  /** Compute the initial value from the whole instance config (migration). */
  resolveDefault?: (config: Record<string, any>) => any;
  /** Kept in the submitted payload but not rendered (e.g. legacy cleanup). */
  hidden?: boolean;
}

interface RunHistoryItem {
  time: string;
  status: string;
  added?: number;
  summary?: string;
  error?: string;
}

interface Props {
  slug: string;
  title: string;
  description: string;
  fields: PluginField[];
  onRun?: () => void;
  running?: boolean;
  runResult?: any;
  resultRenderer?: (result: any) => React.ReactNode;
  topContent?: React.ReactNode;
  children?: React.ReactNode;
  onInstanceLoad?: (instance: any) => void;
  /** Re-read the instance when this value changes (e.g. after first load). */
  reloadToken?: string | number;
}

// Cache plugin list across page switches — avoids redundant HTTP call
let _pluginsCache: any[] | null = null;
let _cacheExpiry = 0;

export default function PluginConfigForm({ slug, title, description, fields, onRun, running, runResult, resultRenderer, topContent, children, onInstanceLoad, reloadToken }: Props) {
  const navigate = useNavigate();
  const [plugin, setPlugin] = useState<any>(null);
  const [instance, setInstance] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [form] = Form.useForm();
  const { t } = useTranslation();
  const screens = Grid.useBreakpoint();
  const isMobile = !screens.md;

  const runHistory: RunHistoryItem[] = Array.isArray(instance?.config?.state?.run_history)
    ? [...instance.config.state.run_history]
        .sort((a: RunHistoryItem, b: RunHistoryItem) => Date.parse(b?.time || '') - Date.parse(a?.time || ''))
    : [];

  const normalizeRunStatus = (s: any) => String(s || '').toLowerCase();
  const isSuccess = (s: any) => ['ok', 'success'].includes(normalizeRunStatus(s));
  const isFailure = (s: any) => ['failed', 'error', 'timeout'].includes(normalizeRunStatus(s));

  const successCount = runHistory.filter((x: any) => isSuccess(x?.status)).length;
  const failedCount = runHistory.filter((x: any) => isFailure(x?.status)).length;
  const latestRun = runHistory[0] || null;
  const latestStatus = running ? 'running' : (latestRun?.status || (instance?.enabled ? 'idle' : 'disabled'));

  const latestSummary = (() => {
    if (!latestRun?.summary) return '-';
    if (typeof latestRun.summary === 'string') {
      try {
        const obj = JSON.parse(latestRun.summary);
        if (obj && typeof obj === 'object') {
          const keys = ['status', 'added', 'uploaded', 'deleted', 'failed', 'updated', 'unchanged'];
          const parts = keys
            .filter((k) => obj[k] !== undefined && obj[k] !== null && obj[k] !== '')
            .map((k) => `${k}:${obj[k]}`);
          return parts.length > 0 ? parts.join(' | ') : latestRun.summary.slice(0, 120);
        }
      } catch {
        return latestRun.summary.slice(0, 120);
      }
      return latestRun.summary.slice(0, 120);
    }
    if (typeof latestRun.summary === 'object') {
      const obj = latestRun.summary;
      const keys = ['status', 'added', 'uploaded', 'deleted', 'failed', 'updated', 'unchanged'];
      const parts = keys
        .filter((k) => obj[k] !== undefined && obj[k] !== null && obj[k] !== '')
        .map((k) => `${k}:${obj[k]}`);
      return parts.length > 0 ? parts.join(' | ') : JSON.stringify(obj).slice(0, 120);
    }
    return String(latestRun.summary).slice(0, 120);
  })();

  const load = async () => {
    setLoading(true);
    try {
      // Use cached plugin list if fresh (<30s)
      const now = Date.now();
      if (!_pluginsCache || now - _cacheExpiry > 30000) {
        const pluginsRes = await api.get('/plugins');
        _pluginsCache = pluginsRes.data as any[];
        _cacheExpiry = now;
      }
      const p = (_pluginsCache as any[]).find((x: any) => x.slug === slug);
      setPlugin(p || null);
      if (!p) { message.error(`Plugin ${slug} not found`); return; }
      const instRes = await api.get(`/plugins/${p.id}/instances`);
      const inst = (instRes.data as any[])[0] || null;
      setInstance(inst);
      onInstanceLoad?.(inst);
      const values: Record<string, any> = {};
      fields.forEach((f) => {
        if (f.type === 'object' && f.fields) {
          values[f.key] = inst?.config?.[f.key] ?? {};
        } else if (f.resolveDefault) {
          // Always run the hook: it both derives a value for an empty config
          // and *upgrades* an existing one (e.g. legacy single-address rows
          // into the structured access list). Using the stored value verbatim
          // here would keep pre-v2 data forever, because the form would save
          // back exactly what it loaded.
          values[f.key] = f.resolveDefault(inst?.config || {});
        } else {
          values[f.key] = inst?.config?.[f.key] ?? f.default;
        }
      });
      form.setFieldsValue({
        ...values,
        _name: inst?.name || title,
        _enabled: inst ? inst.enabled : true,
        schedule_enabled: inst?.config?.schedule_enabled ?? false,
        schedule_cron: inst?.config?.schedule_cron ?? '',
      });
    } catch { message.error('Failed to load plugin'); }
    finally { setLoading(false); }
  };

  useEffect(() => { load(); }, [reloadToken]);

  /** Recursively normalize form values before saving:
   *  - type:'array' comma-strings → string[]
   *  - type:'object' nested fields normalized
   */
  const normalizeConfig = (config: Record<string, any>, flds: PluginField[]): Record<string, any> => {
    const out: Record<string, any> = { ...config };
    for (const f of flds) {
      const v = out[f.key];
      if (f.type === 'array' && typeof v === 'string') {
        out[f.key] = v.split(',').map((s: string) => s.trim()).filter(Boolean);
      } else if (f.type === 'object' && f.fields && typeof v === 'object' && v !== null) {
        out[f.key] = normalizeConfig(v, f.fields);
      }
    }
    return out;
  };

  const handleSave = async () => {
    const values = await form.validateFields();
    if (!plugin) return;
    const { _name, _enabled, ...rawConfig } = values;
    const config = normalizeConfig(rawConfig, fields);
    setSaving(true);
    try {
      const existingState = instance?.config?.state;
      const mergedConfig = { ...config, ...(existingState ? { state: existingState } : {}) };
      const payload = { name: _name, config: mergedConfig, enabled: _enabled };
      if (instance) await api.put(`/plugins/instances/${instance.id}`, payload);
      else await api.post(`/plugins/${plugin.id}/instances`, payload);
      message.success('Saved');
      await load();
    } catch (err: any) { message.error(err?.response?.data?.detail || 'Save failed'); }
    finally { setSaving(false); }
  };

  const renderField = (field: PluginField) => {
    const common = { label: field.label, name: field.key, tooltip: field.help, rules: field.required ? [{ required: true }] : undefined };
    if (field.type === 'custom' && field.render) {
      return (
        <Form.Item
          key={field.key}
          name={field.key}
          label={field.label}
          tooltip={field.help}
          valuePropName="value"
          trigger="onChange"
        >
          {field.render()}
        </Form.Item>
      );
    }
    if (field.type === 'boolean') return <Form.Item {...common} valuePropName="checked"><Switch /></Form.Item>;
    if (field.type === 'number') return <Form.Item {...common}><InputNumber style={{ width: '100%' }} placeholder={field.placeholder} /></Form.Item>;
    if (field.type === 'password') return <Form.Item {...common}><Input.Password placeholder={field.placeholder} /></Form.Item>;
    if (field.type === 'textarea' && field.autoSize) return <Form.Item {...common}><Input.TextArea autoSize={field.autoSize ? { minRows: 3 } : false} rows={field.autoSize ? undefined : 3} placeholder={field.placeholder} /></Form.Item>;
    if (field.type === 'textarea' && !field.autoSize) return <Form.Item {...common}><Input.TextArea rows={3} placeholder={field.placeholder} /></Form.Item>;
    if (field.type === 'select' && field.options) return <Form.Item {...common}><Select options={field.options} placeholder={field.placeholder} /></Form.Item>;
    if (field.type === 'object' && field.fields) {
      return (
        <Card size="small" title={field.label} style={{ marginBottom: 16 }} key={field.key}>
          {field.fields.map((sf) => {
            const nc = { label: sf.label, name: [field.key, sf.key], tooltip: sf.help, rules: sf.required ? [{ required: true }] : undefined };
            if (sf.type === 'boolean') return <Form.Item {...nc} valuePropName="checked"><Switch /></Form.Item>;
            if (sf.type === 'number') return <Form.Item {...nc}><InputNumber style={{ width: '100%' }} placeholder={sf.placeholder} /></Form.Item>;
            if (sf.type === 'password') return <Form.Item {...nc}><Input.Password placeholder={sf.placeholder} /></Form.Item>;
            if (sf.type === 'textarea' && sf.autoSize) return <Form.Item {...nc}><Input.TextArea rows={2} placeholder={sf.placeholder} autoSize={sf.autoSize} /></Form.Item>;
            if (sf.type === 'textarea' && !sf.autoSize) return <Form.Item {...nc}><Input.TextArea rows={2} placeholder={sf.placeholder} /></Form.Item>;
            if (sf.type === 'select' && sf.options) return <Form.Item {...nc}><Select options={sf.options} placeholder={sf.placeholder} /></Form.Item>;
            return <Form.Item {...nc}><Input placeholder={sf.placeholder} /></Form.Item>;
          })}
        </Card>
      );
    }
    if (field.type === 'array') return <Form.Item {...common}><Input placeholder={field.placeholder || 'Comma-separated values'} /></Form.Item>;
    return <Form.Item {...common}><Input placeholder={field.placeholder} /></Form.Item>;
  };

  // Always render UI immediately; load fills in data asynchronously
  return (
    <div>
      <Card style={{ marginBottom: 16 }}>
        <Space style={{ width: '100%', justifyContent: 'space-between', flexWrap: 'wrap' }}>
          <div>
            <Title level={3} style={{ marginBottom: 4 }}>{title}</Title>
            <Paragraph style={{ marginBottom: 0 }}>{description}</Paragraph>
          </div>
          <Space>
            <Tag color={instance?.enabled ? 'green' : 'default'}>{instance?.enabled ? 'Active' : 'Disabled'}</Tag>
            <Button icon={<ReloadOutlined />} onClick={load} loading={loading}>Refresh</Button>
            <Button icon={<FileTextOutlined />} onClick={() => navigate(`/logs?source=${encodeURIComponent(slug)}`)}>Execution Logs</Button>
            {onRun && <Button type="primary" icon={<PlayCircleOutlined />} onClick={async () => { await onRun(); await load(); }} loading={running}>Run Now</Button>}
          </Space>
        </Space>

        <Divider style={{ margin: '14px 0' }} />
        <Space size="large" wrap>
          <div>
            <Typography.Text type="secondary">运行状态</Typography.Text><br />
            <Tag color={latestStatus === 'running' ? 'blue' : isSuccess(latestStatus) ? 'green' : isFailure(latestStatus) ? 'red' : 'default'} style={{ marginTop: 4 }}>
              {latestStatus}
            </Tag>
          </div>
          <div>
            <Typography.Text type="secondary">最后执行时间</Typography.Text><br />
            <Typography.Text>{latestRun?.time ? new Date(latestRun.time).toLocaleString('zh-CN', { hour12: false }) : '-'}</Typography.Text>
          </div>
          <div>
            <Typography.Text type="secondary">最近执行结果</Typography.Text><br />
            <Typography.Text style={isMobile ? { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' } : undefined} ellipsis={!isMobile}>
              {latestSummary}
            </Typography.Text>
          </div>
          <div>
            <Typography.Text type="secondary">成功次数</Typography.Text><br />
            <Tag color="green">{successCount}</Tag>
          </div>
          <div>
            <Typography.Text type="secondary">失败次数</Typography.Text><br />
            <Tag color="red">{failedCount}</Tag>
          </div>
        </Space>
      </Card>

      {topContent}

      {runResult && (
        <Card title="Run Result" style={{ marginBottom: 16 }}>
          {resultRenderer ? resultRenderer(runResult) : (
            <pre style={{
              fontFamily: 'monospace', fontSize: 12, maxHeight: 300, overflow: 'auto',
              whiteSpace: 'pre-wrap', wordBreak: 'break-word', overflowWrap: 'anywhere', margin: 0,
            }}>{JSON.stringify(runResult, null, 2)}</pre>
          )}
        </Card>
      )}

      <Collapse
        style={{ marginBottom: 16 }}
        defaultActiveKey={runHistory.length > 0 ? ['history'] : []}
        items={[{
          key: 'history',
          label: <span><ClockCircleOutlined /> 运行历史 ({runHistory.length})</span>,
          children: runHistory.length > 0 ? (
            isMobile ? (
              <List
                size="small"
                dataSource={runHistory}
                pagination={{ defaultPageSize: 5, showSizeChanger: true, pageSizeOptions: [5, 10, 20, 50] }}
                renderItem={(item) => (
                  <List.Item>
                    <div style={{ width: '100%', minWidth: 0 }}>
                      <Space wrap style={{ marginBottom: 6 }}>
                        <Typography.Text strong>{new Date(item.time).toLocaleString('zh-CN', { hour12: false })}</Typography.Text>
                        <Tag color={isSuccess(item.status) ? 'green' : 'red'}>{item.status}</Tag>
                        {item.added !== undefined && <Typography.Text type="secondary">新增 {item.added}</Typography.Text>}
                      </Space>
                      <div style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word', overflowWrap: 'anywhere', fontFamily: 'monospace', fontSize: 12 }}>
                        {item.summary || item.error || '-'}
                      </div>
                    </div>
                  </List.Item>
                )}
              />
            ) : (
              <Table
                dataSource={runHistory}
                rowKey="time"
                size="small"
                pagination={{ defaultPageSize: 5, showSizeChanger: true, pageSizeOptions: [5, 10, 20, 50], showTotal: (n: number) => t('common.items', { count: n }) }}
                columns={[
                  { title: 'Time', dataIndex: 'time', width: 170, render: (v: string) => new Date(v).toLocaleString('zh-CN', { hour12: false }) },
                  { title: 'Status', dataIndex: 'status', width: 80, render: (s: string) => <Tag color={isSuccess(s) ? 'green' : 'red'}>{s}</Tag> },
                  { title: 'Added', dataIndex: 'added', width: 70 },
                  { title: 'Summary', dataIndex: 'summary', render: (value: string) => <span style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{value}</span> },
                ]}
              />
            )
          ) : (
            <Typography.Text type="secondary">暂无运行历史</Typography.Text>
          ),
        }]}
      />

      {children}

      <Collapse
        items={[{
          key: 'config',
          label: <span><SettingOutlined /> 插件配置</span>,
          children: (
            <Card style={{ boxShadow: 'none' }}>
              <Form form={form} layout="vertical" onFinish={handleSave}>
                <Form.Item name="_name" label="Instance Name" rules={[{ required: true }]}>
                  <Input />
                </Form.Item>
                <Form.Item name="_enabled" label="Enabled" valuePropName="checked"><Switch /></Form.Item>
                {fields.map(renderField)}
                <Divider><Space><ClockCircleOutlined /> Schedule (Optional)</Space></Divider>
                <Form.Item name="schedule_enabled" label="Enable Schedule" valuePropName="checked" tooltip={t('plugins.scheduleHelp')}>
                  <Switch />
                </Form.Item>
                <Form.Item name="schedule_cron" label="Cron Expression" tooltip={t('plugins.cronExprHelp')}>
                  <Input placeholder="*/30 * * * *" style={{ width: 220 }} />
                </Form.Item>
                <Divider />
                <Button type="primary" htmlType="submit" icon={<SaveOutlined />} loading={saving}>Save Configuration</Button>
              </Form>
            </Card>
          ),
        }]}>
      </Collapse>
    </div>
  );
}
