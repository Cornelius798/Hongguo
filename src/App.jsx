import React, { useState } from 'react';

// Phase 0 占位 App：只验证“渲染层 -> preload -> 主进程 -> 核心服务”通路。
// UI 从零重建在后续 phase，这里不搭任何业务界面；设计参照是短剧之家
// （见 docs/ui-reference.md），不往 hongguo-drama V8.5 壳的方向做。
export default function App() {
  const [ping, setPing] = useState('');
  const [cover, setCover] = useState('');

  const callPing = async () => {
    const r = await window.hongguoCore.call('core.ping');
    setPing(JSON.stringify(r));
  };

  const callCover = async () => {
    const r = await window.hongguoCore.call('cover.resolve', {
      url: 'https://p3-pc-sign.douyinpic.com/tos-cn-i-0813/placeholder~tplv-noop.jpeg',
    });
    setCover(JSON.stringify(r));
  };

  return (
    <div style={{ fontFamily: "'Segoe UI Variable', 'Microsoft YaHei', sans-serif", padding: 32 }}>
      <h1 style={{ fontSize: 24 }}>Hongguo <span style={{ color: '#f2a93b' }}>1.0.0</span></h1>
      <p>Phase 0：脚手架 + 引擎底子。UI 从零重建，尚未开始。</p>
      <div style={{ display: 'flex', gap: 12 }}>
        <button onClick={callPing}>core.ping</button>
        <button onClick={callCover}>cover.resolve</button>
      </div>
      {ping && <pre>{ping}</pre>}
      {cover && <pre>{cover}</pre>}
    </div>
  );
}
