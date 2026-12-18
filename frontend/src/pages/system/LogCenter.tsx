import { useState, useEffect, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { Table, Tag, Select, Input, Space, Typography, Button, Grid, List } from 'antd';
import { ReloadOutlined, SearchOutlined, ExportOutlined, FilterOutlined } from '@ant-design/icons';
import api from '../../utils/api';

const { Title } = Typography;

interface LogEntry {
  id: number;
  logger: string;
  level: string;
  source: string;
  message: string;
  timestamp: string;
}

const LEVEL_COLORS: Record<string, string> = { DEBUG: 'default', INFO: 'blue', WARNING: 'orange', ERROR: 'red', CRITICAL: 'magenta' };

/** Human-friendly names; unknown sources fall back to their raw slug. */
const SOURCE_LABELS: Record<string, string> = {
  system: '系统',
  scheduler: '调度器',
  task: '任务',
  pt_rss: '插件:PT RSS',
  alist_upload: '插件:AList 上传',
  cloudflare_ddns: '插件:Cloudflare DDNS',
  cloudflare_pages: '插件:Cloudflare Pages',
  docker_backup: '插件:Docker 备份',
  log_cleanup: '插件:日志清理',
  btrfs_cleanup: '插件:Btrfs 清理',
  rclone_mount: '插件:Rclone 挂载',
  plugin: '插件框架',
  english: '英语学习',
  media: '媒体中心',
  youtube: 'YouTube（已停用）',
  websocket: 'WebSocket',
  notification: '通知中心',
  auth: '认证',
  database: '数据库',
  metrics: '指标',
  api: 'API',
};

/** Prefix used by plugins when they log (see _extract_source on the backend). */
const sourceLabel = (slug: string) => SOURCE_LABELS[slug] || `插件:${slug}`;

export default function LogCenter() {
  const { t } = useTranslation();
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [level, setLevel] = useState<string | undefined>(undefined);
  const [source, setSource] = useState<string | undefined>(undefined);
  const [search, setSearch] = useState('');
  const [limit, setLimit] = useState(200);
  const [sources, setSources] = useState<string[]>([]);
  const screens = Grid.useBreakpoint();
  const isMobile = !screens.md;

  // Sources are derived from the log file itself, so a newly added plugin
  // shows up without touching this file.
  useEffect(() => {
    api.get('/system/logs/sources')
      .then((r) => setSources(Array.isArray(r.data?.sources) ? r.data.sources : []))
      .catch(() => setSources([]));
  }, []);

  const sourceOptions = [
    { label: '全部', value: '' },
    ...sources.map((s) => ({ label: sourceLabel(s), value: s })),
  ];

  const fetchLogs = useCallback(async (showSpinner = false) => {
    if (showSpinner) setLoading(true);
    try {
      const params: any = { limit };
      if (level) params.level = level;
      if (source) params.source = source;
      if (search) params.search = search;
      const res = await api.get('/system/logs', { params });
      setLogs(res.data);
    } catch { /* ignore */ }
    finally { setLoading(false); }
  }, [level, source, search, limit]);

  // Auto-refresh when filters change (debounced for text input)
  useEffect(() => {
    const t = setTimeout(() => fetchLogs(false), 350);
    return () => clearTimeout(t);
  }, [level, source, search, limit, fetchLogs]);

  useEffect(() => { fetchLogs(true); }, []); // Initial load only

  return (
    <div>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12, flexWrap: 'wrap', gap: 8 }}>
        <Title level={4} style={{ margin: 0 }}>📋 {t('system.logs')}</Title>
        <Space wrap>
          <Input placeholder={t('common.search')} prefix={<SearchOutlined />} value={search}
            onChange={(e) => setSearch(e.target.value)} style={{ width: 180 }} allowClear />
          <Select placeholder={t('logs.level')} allowClear style={{ width: 100 }} value={level} onChange={setLevel}
            options={['DEBUG','INFO','WARNING','ERROR','CRITICAL'].map(l=>({label:l,value:l}))} />
          <Select placeholder={t('logs.source')} allowClear style={{ width: 140 }} value={source} onChange={setSource}
            options={sourceOptions} />
          <Button icon={<ReloadOutlined />} onClick={() => fetchLogs(true)}>{t('common.refresh')}</Button>
          <Button icon={<ExportOutlined />}
            onClick={() => window.open('/logs/full', '_blank', 'width=1100,height=800')}>{t('system.fullscreenLogs')}</Button>
        </Space>
      </div>

      <Space wrap style={{ marginBottom: 12 }}>
        <FilterOutlined />
        <Tag color="red" style={{ cursor: 'pointer' }} onClick={() => setLevel(level === 'ERROR' ? undefined : 'ERROR')}>ERROR {level === 'ERROR' ? '✓' : ''}</Tag>
        <Tag color="orange" style={{ cursor: 'pointer' }} onClick={() => setLevel(level === 'WARNING' ? undefined : 'WARNING')}>WARNING {level === 'WARNING' ? '✓' : ''}</Tag>
        <Tag color="blue" style={{ cursor: 'pointer' }} onClick={() => setLevel(level === 'INFO' ? undefined : 'INFO')}>INFO {level === 'INFO' ? '✓' : ''}</Tag>
        <Tag style={{ cursor: 'pointer' }} onClick={() => setLevel(undefined)}>全部</Tag>
      </Space>

      {isMobile ? (
        <List
          loading={loading}
          dataSource={logs}
          pagination={{ pageSize: 50, showSizeChanger: false }}
          renderItem={(item) => (
            <List.Item key={item.id}>
              <div style={{ width: '100%', minWidth: 0 }}>
                <Space wrap size={[6, 4]} style={{ marginBottom: 6 }}>
                  <Tag color={LEVEL_COLORS[item.level] || 'default'} style={{ margin: 0 }}>{item.level}</Tag>
                  <Typography.Text type="secondary">{new Date(item.timestamp).toLocaleString('zh-CN', { hour12: false })}</Typography.Text>
                  <Typography.Text strong>{sourceLabel(item.source)}</Typography.Text>
                </Space>
                <div style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word', overflowWrap: 'anywhere', fontSize: 12, fontFamily: 'monospace' }}>
                  {item.message}
                </div>
                <Typography.Text type="secondary" style={{ fontSize: 11, display: 'block', marginTop: 4 }}>{item.logger}</Typography.Text>
              </div>
            </List.Item>
          )}
        />
      ) : (
        <Table
          dataSource={logs} rowKey="id" size="small" loading={loading}
          pagination={{ defaultPageSize: 200, showSizeChanger: true, pageSizeOptions: [50,100,200,500,1000], showTotal: (total: number) => t('common.items', { count: total }),
            onChange: (_page: number, pageSize: number) => { if (pageSize !== limit) setLimit(pageSize); } }}
          columns={[
            { title: t('common.time'), dataIndex: 'timestamp', width: 170,
              render: (ts: string) => new Date(ts).toLocaleString('zh-CN', { hour12: false }) },
            { title: t('logs.level'), dataIndex: 'level', width: 80,
              render: (l: string) => <Tag color={LEVEL_COLORS[l]||'default'}>{l}</Tag> },
            { title: t('logs.source'), dataIndex: 'source', width: 130 },
            { title: 'Logger', dataIndex: 'logger', width: 150, ellipsis: true },
            { title: t('common.message'), dataIndex: 'message',
              render: (m: string) => <span style={{ fontSize: 12, fontFamily: 'monospace', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{m}</span> },
          ]}
        />
      )}
    </div>
  );
}
