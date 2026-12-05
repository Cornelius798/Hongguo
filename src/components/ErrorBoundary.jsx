import { t } from '../i18n';
import React from 'react';
import './ErrorBoundary.css';

export default class ErrorBoundary extends React.Component {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  // 报错日志落盘（#7，融合自 Hongguo 1.0.2）：真机再崩时能看到错。
  // console + localStorage（重启后设置页可读）+ 主进程落盘 userData/logs/crash-<date>.log。
  componentDidCatch(error, info) {
    const detail = {
      message: error?.message || String(error),
      stack: error?.stack || '',
      componentStack: info?.componentStack || '',
      url: window.location.href,
      time: new Date().toISOString(),
    };
    console.error('[ErrorBoundary] 渲染器异常:', detail.message, detail);
    try { localStorage.setItem('hongguo:last-ui-error', JSON.stringify(detail)); } catch (_) { /* 隐私模式等写不进也不影响 */ }
    try {
      const promise = window.electronAPI?.logRendererError?.(detail);
      if (promise && typeof promise.catch === 'function') promise.catch(() => {});
    } catch (_) { /* 主进程落盘失败也不影响界面 */ }
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return <main className="error-boundary">
      <div role="alert">
        <h1>{t("界面出现异常")}</h1>
        <p>{t("请重新加载后继续使用。若仍出现此提示，请关闭并重新打开应用。")}</p>
      </div>
      <button type="button" className="btn btn-primary" onClick={() => window.location.reload()}>{t("重新加载")}</button>
    </main>;
  }
}
