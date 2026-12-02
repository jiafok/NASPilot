import { useSearchParams } from 'react-router-dom';
import { useEffect, useState, useCallback } from 'react';
import { Typography, Spin, Select, Button } from 'antd';
import { ReloadOutlined } from '@ant-design/icons';
import { getToken } from '../../utils/auth';

const { Title } = Typography;

const LEVEL_OPTIONS = [
  { label: '全部级别', value: '' },
  { label: 'DEBUG', value: 'DEBUG' },
  { label: 'INFO', value: 'INFO' },
  { label: 'WARNING', value: 'WARNING' },
  { label: 'ERROR', value: 'ERROR' },
];

/** Friendly names; unknown sources fall back to the raw slug. */
const SOURCE_LABELS: Record<string, string> = {
  system: '系统',
  scheduler: '调度器',
  task: '任务',
  pt_rss: 'PT RSS',
  alist_upload: 'AList 上传',
  cloudflare_ddns: 'Cloudflare DDNS',
  cloudflare_pages: 'Cloudflare Pages',
  docker_backup: 'Docker 备份',
  log_cleanup: '日志清理',
  btrfs_cleanup: 'Btrfs 清理',
  rclone_mount: 'Rclone 挂载',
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
const sourceLabel = (slug: string) => SOURCE_LABELS[slug] || slug;

export default function LogFullPage() {
  const [params] = useSearchParams();
  const [source, setSource] = useState(params.get('source') || '');
  const [level, setLevel] = useState('');
  const [text, setText] = useState('');
  const [loading, setLoading] = useState(true);
  const [sources, setSources] = useState<string[]>([]);

  // Derived from the log file, so new plugins appear without a code change.
  useEffect(() => {
    const token = getToken();
    const url = new URL('/api/v1/system/logs/sources', window.location.origin);
    fetch(url.toString(), { headers: token ? { Authorization: `Bearer ${token}` } : {} })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => setSources(Array.isArray(d?.sources) ? d.sources : []))
      .catch(() => setSources([]));
  }, []);

  const sourceOptions = [
    { label: '全部来源', value: '' },
    ...sources.map((s) => ({ label: sourceLabel(s), value: s })),
  ];

  const fetchLogs = useCallback(async (showSpinner: boolean) => {
    if (showSpinner) setLoading(true);
    try {
      const token = getToken();
      const url = new URL('/api/v1/system/logs/raw', window.location.origin);
      if (source) url.searchParams.set('source', source);
      if (level) url.searchParams.set('level', level);
      url.searchParams.set('limit', '20000');
      const res = await fetch(url.toString(), {
        headers: { Authorization: `Bearer ${token}` },
      });
      setText(await res.text());
    } catch {}
    finally { setLoading(false); }
  }, [source, level]);

  useEffect(() => { fetchLogs(true); }, [fetchLogs]);
  useEffect(() => {
    const t = setInterval(() => fetchLogs(false), 3000);
    return () => clearInterval(t);
  }, [fetchLogs]);

  const lineCount = text ? text.split('\n').filter(l => l.trim()).length : 0;

  return (
    <div style={{ padding: 8, height: '100vh', display: 'flex', flexDirection: 'column', background: '#1e1e1e' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6, flexWrap: 'wrap' }}>
        <Title level={5} style={{ margin: 0, color: '#e0e0e0' }}>📄 原始日志文件</Title>
        <Select size="small" style={{ width: 130 }} value={source || undefined}
          onChange={(v) => setSource(v || '')} placeholder="来源" options={sourceOptions} />
        <Select size="small" style={{ width: 110 }} value={level || undefined}
          onChange={(v) => setLevel(v || '')} placeholder="级别" options={LEVEL_OPTIONS} />
        <Button size="small" icon={<ReloadOutlined />} onClick={() => fetchLogs(true)}>刷新</Button>
        {loading && <Spin size="small" />}
        <span style={{ color: '#888', fontSize: 11 }}>{lineCount} 行 · 3s 自动刷新</span>
      </div>
      <pre style={{
        flex: 1, overflow: 'auto', margin: 0, padding: '8px 12px', border: 0,
        fontFamily: "'Cascadia Code','Fira Code','Consolas',monospace", fontSize: 11,
        lineHeight: '18px', color: '#d4d4d4', background: '#1a1a1a',
        borderRadius: 6, whiteSpace: 'pre-wrap', wordBreak: 'break-all',
      }}>
        {text || (loading ? '' : '暂无日志')}
      </pre>
    </div>
  );
}
