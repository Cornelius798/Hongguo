import React from 'react';
import { t } from '../i18n';
import { Minus, Square, Copy, X, Pin } from './icons';
import './WindowControls.css';

// 无边框窗口的窗口控制（置顶 / 最小化 / 最大化-还原 / 关闭）：纯展示组件，行为由调用方传入。
// 主界面放在标题栏最右；播放页放在播放器右上角，随底部控制条一起随鼠标显隐。
// 置顶按钮只在调用方传入 onToggleAlwaysOnTop 时出现（播放页）；主界面已有自己的置顶按钮。
// 关闭只发关闭请求：播放页的 X 回主界面、主界面的 X 关应用，由主进程 close 事件决定。
export default function WindowControls({ isMaximized = false, onMinimize, onToggleMaximize, onClose, className = '', alwaysOnTop = false, onToggleAlwaysOnTop, pinBusy = false }) {
  return (
    <div className={`window-controls ${className}`.trim()} role="group" aria-label={t("窗口控制")}>
      {onToggleAlwaysOnTop && <button type="button" className="window-controls-btn window-controls-pin" aria-label={t(alwaysOnTop ? "取消置顶" : "置顶")} title={t(alwaysOnTop ? "取消置顶" : "置顶")} aria-pressed={alwaysOnTop} disabled={pinBusy} onClick={() => onToggleAlwaysOnTop()}>
        <Pin size={16} />
      </button>}
      <button type="button" className="window-controls-btn" aria-label={t("最小化")} title={t("最小化")} onClick={() => onMinimize?.()}>
        <Minus size={16} />
      </button>
      <button type="button" className="window-controls-btn" aria-label={t(isMaximized ? "还原" : "最大化")} title={t(isMaximized ? "还原" : "最大化")} onClick={() => onToggleMaximize?.()}>
        {isMaximized ? <Copy size={14} /> : <Square size={14} />}
      </button>
      <button type="button" className="window-controls-btn window-controls-close" aria-label={t("关闭")} title={t("关闭")} onClick={() => onClose?.()}>
        <X size={16} />
      </button>
    </div>
  );
}
