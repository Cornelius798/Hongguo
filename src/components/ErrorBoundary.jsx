import React from 'react';
import './ErrorBoundary.css';

// 界面异常兜底。componentDidCatch 只记错、不改 UI：
//   - console.error：开发工具 / --enable-logging 可见；
//   - localStorage：最后一次崩溃随身带，刷新不丢；
//   - electronAPI.logRendererError：落盘到 userData/logs/crash-<日>.log，
//     真机再崩不用靠截图猜（调用失败也不阻塞、不弹错）。
const LAST_UI_ERROR_KEY = 'hongguo:last-ui-error';

export default class ErrorBoundary extends React.Component {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error, info) {
    const record = {
      message: String(error?.message || error || 'unknown error'),
      stack: String(error?.stack || ''),
      componentStack: String(info?.componentStack || ''),
      time: new Date().toISOString(),
    };
    try { console.error('[Hongguo] 界面异常', error, record.componentStack); } catch { /* 忽略 */ }
    try { window.localStorage.setItem(LAST_UI_ERROR_KEY, JSON.stringify(record)); } catch { /* 忽略 */ }
    try {
      const call = window.electronAPI?.logRendererError?.(record);
      if (call && typeof call.catch === 'function') call.catch(() => {});
    } catch { /* 忽略 */ }
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return <main className="error-boundary">
      <div role="alert">
        <h1>界面出现异常</h1>
        <p>请重新加载后继续使用。若仍出现此提示，请关闭并重新打开应用。</p>
      </div>
      <button type="button" className="btn btn-primary" onClick={() => window.location.reload()}>重新加载</button>
    </main>;
  }
}
