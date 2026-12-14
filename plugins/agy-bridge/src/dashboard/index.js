export default function PluginDashboard({ api }) {
  const React = api.react;
  const { useEffect, useState, useCallback } = React;
  const h = React.createElement;

  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const resp = await api.serviceFetch('/status');
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      setData(await resp.json());
    } catch (e) {
      setError(String(e?.message || e));
    } finally {
      setLoading(false);
    }
  }, [api]);

  useEffect(() => {
    load();
  }, [load]);

  const unbind = async (bindingKey) => {
    await api.serviceFetch('/bindings/delete', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ bindingKey }),
    });
    load();
  };

  if (loading && !data) {
    return h('div', { style: { padding: 16 } }, '正在加载 Antigravity Bridge 状态...');
  }

  return h(
    'div',
    { style: { padding: 16, maxWidth: 960, fontFamily: 'system-ui, sans-serif' } },
    h('h2', { style: { marginTop: 0 } }, 'Antigravity Bridge（本机桌面端飞书续接）'),
    error ? h('div', { style: { color: '#d93025', marginBottom: 12 } }, `加载失败：${error}`) : null,
    h(
      'div',
      { style: { marginBottom: 16, display: 'flex', gap: 12, alignItems: 'center' } },
      h(
        'span',
        null,
        `Sidecar 状态：${data?.sidecar?.ok ? '🟢 在线 (' + (data.sidecar.lsVersion || '') + ')' : '🔴 离线'}`
      ),
      h('button', { onClick: load }, '刷新')
    ),
    h('h3', null, `当前飞书绑定（${data?.bindings?.length || 0}）`),
    ...(data?.bindings?.length
      ? data.bindings.map((b) =>
          h(
            'div',
            {
              key: b.bindingKey,
              style: {
                border: '1px solid #ddd',
                borderRadius: 6,
                padding: 10,
                marginBottom: 8,
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
              },
            },
            h(
              'div',
              null,
              h('strong', null, `#${b.num} ${b.title}`),
              h('div', { style: { fontSize: 12, color: '#666' } }, `${b.bindingKey} · ${b.conversationId.slice(0, 8)}`)
            ),
            h('button', { onClick: () => unbind(b.bindingKey) }, '断开')
          )
        )
      : [h('div', { key: 'empty', style: { color: '#666', marginBottom: 16 } }, '暂无活跃绑定。在飞书发送 /agy list 5 即可选择会话续接。')]),
    h('h3', null, `最近本机桌面端会话（${data?.conversations?.length || 0}）`),
    ...(data?.conversations || []).map((c) =>
      h(
        'div',
        {
          key: c.id,
          style: { borderBottom: '1px solid #eee', padding: '8px 0' },
        },
        h('strong', null, `#${c.num} ${c.title}`),
        h(
          'div',
          { style: { fontSize: 12, color: '#666' } },
          `${c.runState === 'RUN_STATE_RUNNING' ? '🔵 运行中' : '🟢 空闲'} · ${c.workspaceName || '-'} · ${c.id.slice(0, 8)}`
        )
      )
    )
  );
}
