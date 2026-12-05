import React from 'react';

// 玻璃底层：提供可被半透明表面透出的环境色彩。
// 只保留三团柔光与一层极淡网格；此前的 26 颗漂浮微粒已被 CSS display:none 关闭，
// 属于纯死 DOM（每帧仍在创建节点与动画声明），已移除。
export default function Backdrop() {
  return <div className="cyber-backdrop" aria-hidden="true">
    <div className="cyber-backdrop-glow red" />
    <div className="cyber-backdrop-glow blue" />
    <div className="cyber-backdrop-glow violet" />
    <div className="cyber-backdrop-grid" />
  </div>;
}
