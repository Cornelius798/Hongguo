// DanmakuPanel — 播放页右侧 rail 的“弹幕”tab。
//
// 挂载方式（Phase 2 接入）：
//   <DanmakuPanel danmaku={danmaku} onSeek={seconds => { videoRef.current.currentTime = seconds; }} />
// 其中 `danmaku` 就是 Player.jsx 里已经组装好的 hook 对象
// （useOfficialDanmaku / useCommentDanmaku 的返回值 + sourceKind/setSource），
// 不需要额外的数据源。`onSeek` 由 Phase 2 接到 video 元素；不传则列表只读。
//
// 不含发弹幕输入框：匿名/游客模式发不了弹幕（MyDouyin 需登录后才放行发送，
// hongguoTV 明确标注“Anonymous, read-only”），留一个点上去就报错的发送框
// 是粗糙角落，所以不做。
import { t, useLanguage } from '../i18n';
import React, { useMemo } from 'react';
import {
  DANMAKU_OPACITY_PRESETS, appendBlockedWord, danmakuText, formatDanmakuTime,
} from './danmakuModel.mjs';
import './DanmakuPanel.css';

const MAX_ROWS = 300;

export default function DanmakuPanel({ danmaku, onSeek }) {
  useLanguage();
  const {
    enabled, settings, update, toggle, feed, status, error, loading, retry,
  } = danmaku || {};
  const list = useMemo(() => {
    const raw = feed?.groupedDanmaku || feed?.danmaku || [];
    return [...raw].sort((a, b) => (a.time || 0) - (b.time || 0));
  }, [feed]);
  const rows = list.slice(0, MAX_ROWS);
  const blockText = text => {
    if (!update || !settings) return;
    update({ blockedWords: appendBlockedWord(settings.blockedWords, text) });
  };

  if (!danmaku) return null;
  return (
    <div className="danmaku-panel-list" role="tabpanel" aria-label={t('弹幕')}>
      <div className="danmaku-panel-head">
        <strong>{t('弹幕')}</strong>
        <span className="danmaku-panel-count">{list.length ? t(`共 ${list.length} 条`) : ''}</span>
        <button type="button" className="danmaku-panel-toggle" aria-pressed={!!enabled} onClick={toggle}>
          {enabled ? t('已开启') : t('已关闭')}
        </button>
      </div>

      <div className="danmaku-panel-quick" role="group" aria-label={t('弹幕快捷设置')}>
        {DANMAKU_OPACITY_PRESETS.map(preset => (
          <button
            key={preset}
            type="button"
            className={settings?.opacity === preset ? 'active' : ''}
            aria-pressed={settings?.opacity === preset}
            onClick={() => update?.({ opacity: preset })}
          >
            {preset === 95 ? t('清晰') : preset === 75 ? t('适中') : t('柔和')} {preset}%
          </button>
        ))}
        <select
          aria-label={t('弹幕密度')}
          value={settings?.density || 'normal'}
          onChange={event => update?.({ density: event.target.value })}
        >
          <option value="sparse">{t('稀疏')}</option>
          <option value="normal">{t('适中')}</option>
          <option value="dense">{t('密集')}</option>
        </select>
      </div>

      {!enabled && <p className="danmaku-panel-empty">{t('弹幕已关闭，开启后按视频时间展示。')}</p>}
      {enabled && !rows.length && (
        <p className="danmaku-panel-empty" role="status">
          {t(status || '本集暂无弹幕')}
        </p>
      )}
      {enabled && rows.length > 0 && (
        <ul className="danmaku-panel-rows">
          {rows.map((item, index) => {
            const key = item.id ? `id:${item.id}` : `${item.time}-${index}`;
            const likes = Number.isFinite(item.likes) ? item.likes : 0;
            return (
              <li key={key} className="danmaku-panel-row">
                <button
                  type="button"
                  className="danmaku-panel-jump"
                  disabled={!onSeek}
                  title={onSeek ? t('跳到该时间点') : ''}
                  onClick={() => onSeek?.(item.time || 0)}
                >
                  <span className="danmaku-panel-time">{formatDanmakuTime(item.time || 0)}</span>
                  <span className="danmaku-panel-text" style={{ color: item.color || '#FFFFFF' }}>
                    {danmakuText(item.text, item.count || 1)}
                  </span>
                  {likes > 0 && <span className="danmaku-panel-likes">+{likes}</span>}
                </button>
                <button
                  type="button"
                  className="danmaku-panel-block"
                  title={t('屏蔽这条弹幕')}
                  onClick={() => blockText(item.text)}
                >
                  {t('屏蔽')}
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {list.length > MAX_ROWS && (
        <p className="danmaku-panel-note">{t(`仅显示前 ${MAX_ROWS} 条，共 ${list.length} 条`)}</p>
      )}

      <div className="danmaku-panel-foot">
        <span role="status">{t(status || '')}</span>
        {error && (
          <button type="button" onClick={retry}>{t('重试加载')}</button>
        )}
        {!error && !loading && list.length > 0 && (
          <button type="button" onClick={retry}>{t('加载更多')}</button>
        )}
      </div>
    </div>
  );
}
