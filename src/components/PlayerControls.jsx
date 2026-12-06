import { t, useLanguage } from '../i18n';
import React, { useEffect, useRef, useState } from 'react';
import { Play, Pause, Settings as SettingsIcon } from './icons';
import './PlayerControls.css';
import { DEFAULT_SHORTCUTS, SHORTCUT_ACTIONS, formatShortcut, ignoresPlaybackShortcut, shortcutKey } from '../shortcuts';
import { VideoEnhancementControls } from './VideoEnhancement';
import { DanmakuSettings } from './CommentDanmaku';
import WindowControls from './WindowControls';
import { formatClock, formatQualityMeta } from '../playerDisplay.mjs';

const formatTime = seconds => {
  const value = Math.max(0, Math.floor(seconds || 0));
  return `${Math.floor(value / 60)}:${String(value % 60).padStart(2, '0')}`;
};
const Icon = ({ children }) => <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{t(children)}</svg>;

export default function PlayerControls({ danmaku, enhancement, shortcuts = DEFAULT_SHORTCUTS, onToggleFullscreen, videoRef, stageRef, source, available, floating = false, onToggleFloating, continuing = false, autoContinue = false, rate, onRateChange, onError, pictureMode = 'fit', onPictureModeChange, portrait = false, windowFill = false, onWindowFill, seriesTitle = '', episodes = [], currentIndex, onEpisodeChange, onlineQuality = 'auto', supportsOnlineQuality = false, onQualityChange, onOpenSettings, episodesOpen = false, onOpenEpisodes, onOpenDownloads, cacheNext = false, autoNext = false, autoDelete = false, playbackSettingsBusy = false, onToggleCacheNext, onToggleAutoNext, onToggleAutoDelete, onControlsHiddenChange, decoderMode = 'auto', onDecoderChange, decoderBusy = false, watchMode = false, isMaximized = false, onMinimizeWindow, onToggleMaximizeWindow, onCloseWindow, onExitWatch, alwaysOnTop = false, onToggleAlwaysOnTop, pinBusy = false }) {
  useLanguage();
  const mobile = window.electronAPI?.platform === 'android';
  const controlsIdleMs = 3000;
  const [media, setMedia] = useState({ paused: true, ended: false, time: 0, duration: 0, muted: false, volume: 1 });
  const [fullscreen, setFullscreen] = useState(false);
  const [clock, setClock] = useState(() => formatClock());
  const [menuOpen, setMenuOpen] = useState(false);
  const [danmakuOpen, setDanmakuOpen] = useState(false);
  const [selectionPanel, setSelectionPanel] = useState(null);
  const selectionRef = useRef(null);
  // 窄窗（≤1080px）时底栏音量滑杆被隐藏：点喇叭弹一个小浮层调音量，点外面收起。
  // 宽窗保持现状（点喇叭就是静音/取消静音，常驻滑杆调大小）。
  const [volumeOpen, setVolumeOpen] = useState(false);
  const volumeRef = useRef(null);
  const [isNarrow, setIsNarrow] = useState(() => {
    if (typeof window === 'undefined') return false;
    return window.matchMedia?.('(max-width: 1080px)')?.matches ?? false;
  });
  const episodeButtonRef = useRef(null);
  const qualityButtonRef = useRef(null);
  const [selectionHeight, setSelectionHeight] = useState(360);
  const danmakuPanelRef = useRef(null);
  const danmakuButtonRef = useRef(null);
  const [danmakuHeight, setDanmakuHeight] = useState(300);
  const [menuHeight, setMenuHeight] = useState(240);
  const [controlsHidden, setControlsHidden] = useState(false);
  const controlsHiddenRef = useRef(controlsHidden);
  controlsHiddenRef.current = controlsHidden;
  useEffect(() => { onControlsHiddenChange?.(controlsHidden); }, [controlsHidden, onControlsHiddenChange]);
  const controlsRef = useRef(null);
  const menuRef = useRef(null);
  const menuButtonRef = useRef(null);
  const speedRef = useRef(null);
  const navigationKeysRef = useRef(new Set());
  const pointerRef = useRef(null);
  const idleDeadlineRef = useRef(0);
  // 小幻式显隐：鼠标放在顶栏窗口按钮/底栏控制条上时不藏；移走立刻藏。
  // hover 状态由根容器的 pointerover/pointerout 维护（见 onControlsPointerOver/Out）。
  const hoveringControlsRef = useRef(false);
  // effect 内的 hide() 由此透出，供容器 pointerout 离开控制时立刻藏起。
  const hideControlsRef = useRef(() => {});
  const expanded = fullscreen || windowFill;
  const nextEpisode = episodes.find(episode => episode.vid_index > currentIndex && !episode.locked);
  const prevEpisode = [...episodes].reverse().find(episode => episode.vid_index < currentIndex && !episode.locked);
  const [sleepMinutes, setSleepMinutes] = useState(0);
  useEffect(() => {
    if (!sleepMinutes) return undefined;
    const timer = setTimeout(() => {
      setSleepMinutes(0);
      videoRef.current?.pause();
    }, sleepMinutes * 60 * 1000);
    return () => clearTimeout(timer);
  }, [sleepMinutes, videoRef]);

  useEffect(() => {
    if (!menuOpen) return;
    const stageWindow = stageRef.current?.ownerDocument?.defaultView || window;
    const measure = () => {
      const stage = stageRef.current?.getBoundingClientRect?.();
      const button = menuButtonRef.current?.getBoundingClientRect?.();
      if (stage && button) setMenuHeight(Math.max(96, button.top - Math.max(8, stage.top) - 16));
    };
    measure();
    const Observer = stageWindow.ResizeObserver;
    const observer = typeof Observer === 'function' ? new Observer(measure) : null;
    if (stageRef.current) observer?.observe(stageRef.current);
    stageWindow.addEventListener('resize', measure);
    return () => { observer?.disconnect(); stageWindow.removeEventListener('resize', measure); };
  }, [menuOpen, fullscreen, windowFill, floating, stageRef]);

  useEffect(() => {
    if (!windowFill) return;
    const stageWindow = stageRef.current?.ownerDocument?.defaultView || window;
    const escape = event => { if (event.key === 'Escape' && !event.defaultPrevented && !event.target.closest?.('.danmaku-settings')) onWindowFill(false); };
    stageWindow.addEventListener('keydown', escape);
    return () => stageWindow.removeEventListener('keydown', escape);
  }, [windowFill, onWindowFill, floating, stageRef]);

  useEffect(() => {
    const stage = stageRef.current;
    const stageDocument = stage?.ownerDocument || document;
    const stageWindow = stageDocument.defaultView || window;
    let timer;
    let pauseTimer;
    let dragging = false;
    const hide = () => {
      // 小幻式：鼠标放在控制条/窗口按钮上时不藏（闲置计时也不跑），
      // 只有鼠标不在任何控制上时才允许藏。
      if (hoveringControlsRef.current) return;
      if (available && !media.paused && !menuOpen && !danmakuOpen && !selectionPanel && !episodesOpen && !dragging && !controlsRef.current?.querySelector(':focus-visible')) {
        // Clear pointer focus so the next playback key cannot highlight a hidden button.
        if (controlsRef.current?.contains(stageDocument.activeElement)) stageDocument.activeElement.blur();
        setControlsHidden(true);
      }
    };
    hideControlsRef.current = hide;
    const scheduleHide = () => {
      clearTimeout(timer);
      if (hoveringControlsRef.current) return; // 放在控制上时不设隐藏计时。
      if (available && !media.paused && !menuOpen && !danmakuOpen && !selectionPanel && !episodesOpen && !dragging) {
        // Fullscreen and source changes keep the deadline set by actual user activity.
        if (!idleDeadlineRef.current) idleDeadlineRef.current = Date.now() + controlsIdleMs;
        timer = setTimeout(hide, Math.max(0, idleDeadlineRef.current - Date.now()));
      }
    };
    const reveal = () => { clearTimeout(pauseTimer); idleDeadlineRef.current = Date.now() + controlsIdleMs; setControlsHidden(false); scheduleHide(); };
    const onPointerLeave = event => { if (mobile && event?.pointerType === 'touch') return; pointerRef.current = null; clearTimeout(timer); hide(); };
    const onKey = event => {
      const physicalKey = event.code || event.key;
      // Keep the release paired across source/effect changes, even if Shift is released first.
      if (event.type === 'keyup' && navigationKeysRef.current.delete(physicalKey)) return;
      if (['Shift', 'Control', 'Alt', 'Meta'].includes(event.key)) return;
      if (event.key === 'Tab') { reveal(); return; }
      if (menuOpen || danmakuOpen || selectionPanel || ignoresPlaybackShortcut(event.target, event.key)) return;
      const key = shortcutKey(event);
      const action = key && SHORTCUT_ACTIONS.find(item => shortcuts[item.id] === key);
      if (!action) return;
      if (action.id === 'play') { reveal(); return; }
      if (event.type === 'keydown') {
        navigationKeysRef.current.add(physicalKey);
        // Keyboard-only playback actions must not extend pointer inactivity.
      }
    };
    const onPointerMove = event => {
      const previous = pointerRef.current;
      pointerRef.current = { x: event.screenX, y: event.screenY };
      // Native fullscreen/source changes can dispatch a move without moving the pointer.
      if (previous ? previous.x === event.screenX && previous.y === event.screenY : !event.movementX && !event.movementY) return;
      reveal();
    };
    const startDrag = event => { dragging = !!event.target.closest?.('input[type="range"]'); reveal(); };
    const stopDrag = () => { if (dragging) { dragging = false; reveal(); } };
    const onFocus = event => {
      // Tab and pointerdown reveal immediately; media focus churn is not user activity.
      if (controlsRef.current?.contains(event.target)) reveal();
      else scheduleHide();
    };
    stage?.addEventListener('pointermove', onPointerMove);
    stage?.addEventListener('pointerleave', onPointerLeave);
    stage?.addEventListener('pointerdown', startDrag);
    stage?.addEventListener('focusin', onFocus);
    stage?.addEventListener('focusout', scheduleHide);
    stageWindow.addEventListener('keydown', onKey, true);
    stageWindow.addEventListener('keyup', onKey, true);
    stageWindow.addEventListener('pointerup', stopDrag);
    stageWindow.addEventListener('pointercancel', stopDrag);
    const onBlur = () => { navigationKeysRef.current.clear(); stopDrag(); onPointerLeave(); };
    stageWindow.addEventListener('blur', onBlur);
    // Source changes and automatic handoffs are not user activity.
    if (menuOpen || danmakuOpen || selectionPanel || (!continuing && !available)) reveal();
    else if (!continuing && media.paused && !(media.ended && autoContinue)) {
      // A native pause can precede ended; explicit key/click pauses already reveal immediately.
      if (autoContinue && controlsHiddenRef.current) pauseTimer = setTimeout(() => {
        if (videoRef.current?.paused && !videoRef.current.ended) reveal();
      }, 120);
      else reveal();
    } else scheduleHide();
    return () => {
      clearTimeout(timer);
      clearTimeout(pauseTimer);
      hideControlsRef.current = () => {};
      stage?.removeEventListener('pointermove', onPointerMove);
      stage?.removeEventListener('pointerleave', onPointerLeave);
      stage?.removeEventListener('pointerdown', startDrag);
      stage?.removeEventListener('focusin', onFocus);
      stage?.removeEventListener('focusout', scheduleHide);
      stageWindow.removeEventListener('keydown', onKey, true);
      stageWindow.removeEventListener('keyup', onKey, true);
      stageWindow.removeEventListener('pointerup', stopDrag);
      stageWindow.removeEventListener('pointercancel', stopDrag);
      stageWindow.removeEventListener('blur', onBlur);
    };
  }, [portrait, expanded, available, media.paused, media.ended, continuing, autoContinue, menuOpen, danmakuOpen, selectionPanel, source, floating, stageRef, shortcuts, controlsIdleMs, episodesOpen]);

  useEffect(() => {
    setMenuOpen(false);
    setDanmakuOpen(false);
    setSelectionPanel(null);
    const video = videoRef.current;
    if (!video) return;
    const sync = (event) => {
      const next = {
        paused: video.paused,
        ended: video.ended,
        time: Number.isFinite(video.currentTime) ? video.currentTime : 0,
        duration: Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0,
        muted: video.muted,
        volume: video.volume,
        width: available ? video.videoWidth : 0,
        height: available ? video.videoHeight : 0,
      };
      setMedia(prev => {
        if (event?.type === 'timeupdate'
          && prev.paused === next.paused && prev.ended === next.ended
          && prev.duration === next.duration && prev.muted === next.muted
          && prev.volume === next.volume && prev.width === next.width && prev.height === next.height
          && Math.abs(prev.time - next.time) < 0.25) return prev;
        return next;
      });
    };
    const events = ['play', 'pause', 'ended', 'timeupdate', 'loadedmetadata', 'durationchange', 'volumechange', 'emptied', 'resize'];
    events.forEach(name => video.addEventListener(name, sync));
    sync();
    return () => events.forEach(name => video.removeEventListener(name, sync));
  }, [videoRef, source, available]);

  useEffect(() => {
    const stageDocument = stageRef.current?.ownerDocument || document;
    const sync = () => setFullscreen(stageDocument.fullscreenElement === stageRef.current);
    stageDocument.addEventListener('fullscreenchange', sync);
    sync();
    return () => stageDocument.removeEventListener('fullscreenchange', sync);
  }, [floating, stageRef]);

  useEffect(() => {
    if (!expanded) return;
    setClock(formatClock());
    // 只到分钟，15 秒刷新一次即可，不随播放进度重渲染。
    const timer = setInterval(() => setClock(formatClock()), 15000);
    return () => clearInterval(timer);
  }, [expanded]);

  useEffect(() => {
    if (!menuOpen) return;
    const stageDocument = stageRef.current?.ownerDocument || document;
    speedRef.current?.focus();
    const outside = event => { if (!menuRef.current?.contains(event.target)) setMenuOpen(false); };
    const escape = event => {
      if (event.key !== 'Escape') return;
      event.preventDefault(); event.stopPropagation();
      setMenuOpen(false); menuButtonRef.current?.focus();
    };
    stageDocument.addEventListener('pointerdown', outside);
    stageDocument.addEventListener('keydown', escape);
    return () => { stageDocument.removeEventListener('pointerdown', outside); stageDocument.removeEventListener('keydown', escape); };
  }, [menuOpen, floating, stageRef]);

  useEffect(() => {
    if (!danmakuOpen) return;
    const stageDocument = stageRef.current?.ownerDocument || document;
    const stageWindow = stageDocument.defaultView || window;
    const measure = () => {
      const stage = stageRef.current?.getBoundingClientRect();
      const controls = controlsRef.current?.getBoundingClientRect();
      if (stage && controls) setDanmakuHeight(Math.max(60, controls.top - stage.top - 12));
    };
    const outside = event => {
      if (!danmakuPanelRef.current?.contains(event.target) && !danmakuButtonRef.current?.contains(event.target)) setDanmakuOpen(false);
    };
    const escape = event => {
      if (event.key !== 'Escape') return;
      event.preventDefault(); event.stopPropagation();
      setDanmakuOpen(false); (mobile ? menuButtonRef : danmakuButtonRef).current?.focus();
    };
    measure();
    const Observer = stageWindow.ResizeObserver;
    const observer = typeof Observer === 'function' ? new Observer(measure) : null;
    if (stageRef.current) observer?.observe(stageRef.current);
    if (controlsRef.current) observer?.observe(controlsRef.current);
    stageDocument.addEventListener('pointerdown', outside);
    stageDocument.addEventListener('keydown', escape);
    return () => { observer?.disconnect(); stageDocument.removeEventListener('pointerdown', outside); stageDocument.removeEventListener('keydown', escape); };
  }, [danmakuOpen, floating, stageRef]);

  useEffect(() => {
    if (!selectionPanel) return;
    const stageDocument = stageRef.current?.ownerDocument || document;
    const stageWindow = stageDocument.defaultView || window;
    const selected = selectionRef.current?.querySelector('[aria-current="true"], [aria-pressed="true"]');
    selected?.focus({ preventScroll: true });
    selected?.scrollIntoView({ block: 'nearest' });
    const measure = () => {
      const stage = stageRef.current?.getBoundingClientRect?.();
      const controls = controlsRef.current?.getBoundingClientRect?.();
      if (stage && controls) setSelectionHeight(Math.max(60, Math.min(440, controls.top - stage.top - 16)));
    };
    const outside = event => { if (!selectionRef.current?.contains(event.target)) setSelectionPanel(null); };
    const escape = event => {
      if (event.key !== 'Escape') return;
      event.preventDefault(); event.stopPropagation();
      setSelectionPanel(null);
      (selectionPanel === 'episodes' ? episodeButtonRef : qualityButtonRef).current?.focus();
    };
    measure();
    const Observer = stageWindow.ResizeObserver;
    const observer = typeof Observer === 'function' ? new Observer(measure) : null;
    if (stageRef.current) observer?.observe(stageRef.current);
    if (controlsRef.current) observer?.observe(controlsRef.current);
    stageDocument.addEventListener('pointerdown', outside);
    stageDocument.addEventListener('keydown', escape);
    stageWindow.addEventListener('resize', measure);
    return () => {
      observer?.disconnect();
      stageDocument.removeEventListener('pointerdown', outside);
      stageDocument.removeEventListener('keydown', escape);
      stageWindow.removeEventListener('resize', measure);
    };
  }, [selectionPanel, expanded, floating, stageRef]);

  // 跟踪窗口宽度：回到宽窗时自动收起音量浮层（宽窗不需要它）。
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return undefined;
    const query = window.matchMedia('(max-width: 1080px)');
    const update = () => {
      setIsNarrow(query.matches);
      if (!query.matches) setVolumeOpen(false);
    };
    update();
    if (typeof query.addEventListener === 'function') query.addEventListener('change', update);
    else if (typeof query.addListener === 'function') query.addListener(update);
    return () => {
      if (typeof query.removeEventListener === 'function') query.removeEventListener('change', update);
      else if (typeof query.removeListener === 'function') query.removeListener(update);
    };
  }, []);

  // 音量浮层：点外面或按 Esc 收起（与选集/清晰度浮层同一做法）。
  useEffect(() => {
    if (!volumeOpen) return undefined;
    const stageDocument = stageRef.current?.ownerDocument || document;
    const outside = event => { if (!volumeRef.current?.contains(event.target)) setVolumeOpen(false); };
    const escape = event => {
      if (event.key !== 'Escape') return;
      event.preventDefault(); event.stopPropagation();
      setVolumeOpen(false);
    };
    stageDocument.addEventListener('pointerdown', outside);
    stageDocument.addEventListener('keydown', escape);
    return () => {
      stageDocument.removeEventListener('pointerdown', outside);
      stageDocument.removeEventListener('keydown', escape);
    };
  }, [volumeOpen, stageRef]);

  const toggleSelection = panel => {
    setMenuOpen(false); setDanmakuOpen(false);
    setSelectionPanel(open => open === panel ? null : panel);
  };

  const closeDanmaku = () => { setDanmakuOpen(false); (mobile ? menuButtonRef : danmakuButtonRef).current?.focus(); };

  const togglePlay = async () => {
    const video = videoRef.current;
    if (!available || !video) return;
    try { if (video.paused) await video.play(); else video.pause(); }
    catch { onError?.('暂时无法播放，请重试本集'); }
  };
  const toggleFloating = async () => {
    const video = videoRef.current;
    if (!available || !video) return;
    try { await onToggleFloating?.(); }
    catch (error) { onError?.(error?.message || '无法切换悬浮窗，请重试'); }
  };
  const seek = event => {
    const video = videoRef.current;
    if (!available || !video || !media.duration) return;
    try { video.currentTime = Math.max(0, Math.min(media.duration, Number(event.target.value))); }
    catch { onError?.('暂时无法跳转，请稍后重试'); }
  };
  const changeVolume = event => {
    const video = videoRef.current;
    if (!video) return;
    video.volume = Number(event.target.value);
    video.muted = video.volume === 0;
  };

  // 小幻式显隐（根容器 pointerover/pointerout，冒泡自顶栏窗口按钮与底栏控制条）：
  // 鼠标放在任一控制上 → 一直亮着，闲置计时暂停；从控制上移走（且没进另一个控制）→ 立刻藏起。
  // 鼠标只在画面上（不在控制上）时，仍按 controlsIdleMs 闲置后藏（见 effect 内 scheduleHide）。
  const onControlsPointerOver = event => {
    if (!event.target?.closest?.('.player-window-controls, .player-controls-bar')) return;
    hoveringControlsRef.current = true;
  };
  const onControlsPointerOut = event => {
    if (!event.target?.closest?.('.player-window-controls, .player-controls-bar')) return;
    const next = event.relatedTarget;
    if (next?.closest?.('.player-window-controls, .player-controls-bar')) return;
    hoveringControlsRef.current = false;
    hideControlsRef.current?.();
  };

  return (
    <div className={`player-controls ${controlsHidden ? 'controls-hidden' : ''}`} role="group" aria-label={t("视频播放控制")} onPointerOver={onControlsPointerOver} onPointerOut={onControlsPointerOut}>
      {/* 独立播放页顶栏（小幻式）：剧名在左上角，置顶+最小化/最大化/X 在右上角，
          随底部控制条同一闲置计时器显隐；剧名只是文字，不挡顶部拖拽。 */}
      {watchMode && <span className="player-top-title" title={t(`${seriesTitle || t('正在播放')} · 第 ${currentIndex} 集`)}>{seriesTitle || t('正在播放')} · {t("第 {0} 集", [currentIndex])}</span>}
      {/* 独立播放页的 X：退出播放页、回主界面并暂停，绝不关窗口（真正退出只走
          主窗口顶栏的 X）。不用 onCloseWindow（它调 window.close()，要靠主进程
          watch-close-guard 的 watch-mode-changed 同步，竞态下会偶尔直接关软件）。 */}
      {watchMode && <WindowControls className="player-window-controls" isMaximized={isMaximized} onMinimize={onMinimizeWindow} onToggleMaximize={onToggleMaximizeWindow} onClose={typeof onExitWatch === 'function' ? onExitWatch : onCloseWindow} alwaysOnTop={alwaysOnTop} onToggleAlwaysOnTop={onToggleAlwaysOnTop} pinBusy={pinBusy} />}
      {/* 独立播放页顶部拖拽条：无边框窗口靠它移动；只在控制条可见时可拖，
          闲置隐藏后不挡视频点按/双击全屏；窗口控制按钮在它之上、仍可点。 */}
      {watchMode && <div className="player-drag-strip" aria-hidden="true" />}
      {expanded && !watchMode && <div className="player-now-playing" aria-label={t("当前播放信息")}>
        <div className="player-now-title"><strong title={seriesTitle}>{(seriesTitle || t('正在播放'))}</strong><span>{t("第 {0} 集", [currentIndex])}</span></div>
        <div className="player-now-meta">{t(formatQualityMeta(media.width, media.height))}</div>
        <time className="player-clock" dateTime={clock} aria-label={t(`当前时间 ${clock}`)}>{t(clock)}</time>
      </div>}
      <div ref={controlsRef} className="player-controls-bar">
      <input className="player-controls-seek" type="range" aria-label={t("播放进度")} aria-valuetext={`${formatTime(media.time)} / ${formatTime(media.duration)}`} min="0" max={media.duration || 0} step="0.1" value={Math.min(media.time, media.duration)} disabled={!available || !media.duration} onChange={seek} />
      <div className="player-controls-row">
        {/* 小幻式底栏：左 = 弹幕，中间 = 上一集/播放/下一集（居中），右 = 时间 + 选集/清晰度 + 音量 + 全屏 + 倍速 + 更多。 */}
        <div className="player-controls-side player-controls-left">
          {danmaku && <div className="player-controls-danmaku">
            <button type="button" data-player-menu className={`danmaku-icon-button ${danmaku.enabled ? 'danmaku-enabled' : ''}`} aria-label={t(`${danmaku.enabled ? '关闭' : '开启'}${danmaku.sourceKind === 'official' ? '时间轴弹幕' : '本集评论'}`)} aria-pressed={danmaku.enabled}
              title={t(danmaku.supported ? (danmaku.sourceKind === 'official' ? '按视频时间展示时间轴弹幕' : '依次展示本集评论，与视频时间无对应') : '仅红果来源的当前集支持弹幕')} disabled={!danmaku.supported} onClick={danmaku.toggle}><span className="danmaku-symbol" aria-hidden="true">{t("弹")}<span className="danmaku-state-mark" /></span></button>
            <button type="button" data-player-menu className="danmaku-icon-button" ref={danmakuButtonRef} aria-label={t("弹幕设置")} title={t("弹幕来源与显示设置")} aria-haspopup="dialog" aria-expanded={danmakuOpen}
              onClick={() => { setMenuOpen(false); setSelectionPanel(null); setDanmakuOpen(open => !open); }}>
              <span className="danmaku-symbol" aria-hidden="true">{t("弹")}<span className="danmaku-settings-mark"><SettingsIcon size={10} /></span></span>
            </button>
            {danmakuOpen && <DanmakuSettings danmaku={danmaku} onClose={closeDanmaku} panelRef={danmakuPanelRef} maxHeight={danmakuHeight} />}
          </div>}
        </div>
        <div className="player-controls-transport">
          <button type="button" data-player-control aria-label={t("上一集")} title={t(`上一集（${formatShortcut(shortcuts.previous, t)}）`)} disabled={!prevEpisode} onClick={() => prevEpisode && onEpisodeChange(prevEpisode.vid_index)}>
            <Icon><path d="m19 4-11 8 11 8V4Zm-14 0v16" /></Icon>
          </button>
          <button type="button" data-player-control aria-label={t(media.paused ? '播放' : '暂停')} title={t(`播放/暂停（${formatShortcut(shortcuts.play, t)}）`)} disabled={!available} onClick={togglePlay}>{media.paused ? <Play size={18} /> : <Pause size={18} />}</button>
          <button type="button" data-player-control aria-label={t("下一集")} title={t(`下一集（${formatShortcut(shortcuts.next, t)}）`)} disabled={!nextEpisode} onClick={() => nextEpisode && onEpisodeChange(nextEpisode.vid_index)}>
            <Icon><path d="m5 4 11 8-11 8V4Zm14 0v16" /></Icon>
          </button>
        </div>
        <div className="player-controls-side player-controls-right">
          <span className="player-controls-time">{t(formatTime(media.time))} / {t(formatTime(media.duration))}</span>
          <div className="player-controls-selection" data-player-menu ref={selectionRef}>
            {!!episodes.length && <button type="button" ref={episodeButtonRef} aria-label={t("选集")} aria-haspopup="dialog" aria-expanded={episodesOpen || selectionPanel === 'episodes'}
              onClick={() => (watchMode || (mobile && !fullscreen)) && onOpenEpisodes ? onOpenEpisodes() : toggleSelection('episodes')}>{t("选集")}</button>}
            {!mobile && onQualityChange && <button type="button" ref={qualityButtonRef} aria-label={t("清晰度")} aria-haspopup="dialog" aria-expanded={selectionPanel === 'quality'}
              onClick={() => toggleSelection('quality')}>{t(onlineQuality === 'compat' ? (mobile ? '兼容' : '老电脑') : onlineQuality === 'auto' ? (media.width > 0 && media.height > 0 ? `${Math.min(media.width, media.height)}P` : '自动') : onlineQuality.toUpperCase())}</button>}
            {selectionPanel === 'episodes' && <div className="player-controls-popover player-episode-popover" role="dialog" aria-label={t("选集面板")} style={{ maxHeight: selectionHeight }}>
              <div className="player-popover-heading"><strong>{t("选集")}</strong><span>{t("第 {0} 集 / 共 {1} 集", [currentIndex, episodes.length])}</span></div>
              <div className="player-episode-grid">
                {episodes.map(episode => <button type="button" key={episode.vid_index} aria-label={t(`播放第 ${episode.vid_index} 集`)} aria-current={episode.vid_index === currentIndex ? 'true' : undefined}
                  disabled={episode.locked} title={t(episode.locked ? '来源未开放本集' : `播放第 ${episode.vid_index} 集`)}
                  onClick={() => { setSelectionPanel(null); episodeButtonRef.current?.focus(); onEpisodeChange(episode.vid_index); }}>
                  {t(episode.vid_index)}{episode.locked && <small>{t("未开放")}</small>}
                </button>)}
              </div>
            </div>}
            {selectionPanel === 'quality' && <div className="player-controls-popover player-quality-popover" role="dialog" aria-label={t("清晰度面板")} style={{ maxHeight: selectionHeight }}>
              <div className="player-popover-heading"><strong>{t("清晰度")}</strong></div>
              <p className="player-quality-current">{t("当前画面：")}{t(media.width > 0 && media.height > 0 ? `${Math.min(media.width, media.height)}P（${media.width} × ${media.height}）` : '等待视频信息')}</p>
              <div role="group" aria-label={t("选择播放清晰度")}>
                {(supportsOnlineQuality ? ['auto', 'compat', '720p', '1080p'] : ['auto']).map(quality => <button type="button" key={quality} aria-label={t('选择 {0}', [t(quality === 'compat' ? '老电脑' : quality === 'auto' ? '自动' : quality.toUpperCase())])}
                  aria-pressed={onlineQuality === quality} onClick={() => { setSelectionPanel(null); qualityButtonRef.current?.focus(); if (quality !== onlineQuality) onQualityChange(quality); }}>
                  <span>{t(quality === 'compat' ? (mobile ? '兼容片源（H.264优先）' : '老电脑（H.264优先）') : quality === 'auto' ? (supportsOnlineQuality ? '自动（1080P优先）' : '由片源决定') : quality.toUpperCase())}</span><span aria-hidden="true">{t(onlineQuality === quality ? '✓' : '')}</span>
                </button>)}
              </div>
              <p className="player-quality-hint">{t(supportsOnlineQuality ? mobile ? '自动优先1080P，失败后尝试720P与兼容片源；手动指定画质时保持固定。兼容片源优先H.264，画质可能降低。安卓使用系统解码，ByteVC2转换暂未接入。切换保留进度和暂停状态。' : '自动优先1080P，失败后尝试720P和兼容片源。老电脑优先H.264，画质可能降低；开启兼容模式时，已知H.265片源提前转码，CPU较慢仍需等待。手动720P / 1080P保持固定画质；切换保留进度和暂停状态。' : '此来源的清晰度由片源决定，暂不支持指定画质。当前画面分辨率不代表来源的最高画质。')}</p>
            </div>}
          </div>
          <div className="player-controls-volume" ref={volumeRef}>
            <button type="button" data-player-control aria-label={t(isNarrow ? '音量' : (media.muted ? '取消静音' : '静音'))} title={t(isNarrow ? '音量' : (media.muted ? '取消静音' : '静音'))} aria-haspopup={isNarrow ? 'dialog' : undefined} aria-expanded={isNarrow ? volumeOpen : undefined} onClick={() => {
              // 窄窗：常驻滑杆被隐藏，点喇叭弹浮层调音量；宽窗：点喇叭就是静音。
              if (isNarrow) { setMenuOpen(false); setDanmakuOpen(false); setSelectionPanel(null); setVolumeOpen(open => !open); return; }
              const video = videoRef.current; if (video) video.muted = !video.muted;
            }}>
              <Icon><path d="M11 5 6 9H3v6h3l5 4Z" />{media.muted ? <path d="m16 9 5 6m0-6-5 6" /> : <path d="M15 8a6 6 0 0 1 0 8m3-11a10 10 0 0 1 0 14" />}</Icon>
            </button>
            <input type="range" aria-label={t("音量")} aria-valuetext={`${Math.round((media.muted ? 0 : media.volume) * 100)}%`} min="0" max="1" step="0.05" value={media.muted ? 0 : media.volume} onChange={changeVolume} />
            {isNarrow && volumeOpen && <div className="player-volume-popover" role="dialog" aria-label={t("音量")}>
              <button type="button" data-player-control aria-label={t(media.muted ? '取消静音' : '静音')} title={t(media.muted ? '取消静音' : '静音')} onClick={() => { const video = videoRef.current; if (video) video.muted = !video.muted; }}>
                <Icon><path d="M11 5 6 9H3v6h3l5 4Z" />{media.muted ? <path d="m16 9 5 6m0-6-5 6" /> : <path d="M15 8a6 6 0 0 1 0 8m3-11a10 10 0 0 1 0 14" />}</Icon>
              </button>
              <input type="range" aria-label={t("音量")} aria-valuetext={`${Math.round((media.muted ? 0 : media.volume) * 100)}%`} min="0" max="1" step="0.05" value={media.muted ? 0 : media.volume} onChange={changeVolume} />
              <span className="player-volume-value">{t(`${Math.round((media.muted ? 0 : media.volume) * 100)}%`)}</span>
            </div>}
          </div>
          <button type="button" data-player-control aria-label={t(expanded ? '退出全屏' : '全屏')} title={t(expanded ? '退出全屏（{0}）' : portrait ? '填满当前窗口（{0}）' : '全屏（{0}）', [formatShortcut(shortcuts.fullscreen, t)])} onClick={onToggleFullscreen}>
            <Icon><path d={expanded ? 'M9 3v6H3m12-6v6h6M9 21v-6H3m12 6v-6h6' : 'M9 3H3v6m12-6h6v6M3 15v6h6m12-6v6h-6'} /></Icon>
          </button>
          {mobile ? <select data-player-menu className="player-controls-rate" aria-label={t("播放速度")} value={rate} onChange={event => { idleDeadlineRef.current = Date.now() + controlsIdleMs; event.currentTarget.blur(); onRateChange(Number(event.target.value)); }}>
            {Array.from({ length: 11 }, (_, index) => 0.5 + index * 0.25).map(value => <option key={value} value={value}>{t(value)}×</option>)}
          </select> : <button type="button" data-player-control className="player-controls-rate" aria-label={t("增加播放速度")} title={t(`播放速度 ${rate}×，点击增加 0.25 倍，3 倍后回到 1 倍`)} onClick={() => onRateChange(rate >= 3 ? 1 : Math.min(3, rate + 0.25))}>{t(rate)}×</button>}
          <div className="player-controls-options" data-player-menu ref={menuRef}>
            <button type="button" ref={menuButtonRef} aria-label={t("更多播放选项")} title={t("更多播放选项")} aria-haspopup="dialog" aria-expanded={menuOpen} onClick={() => { setDanmakuOpen(false); setSelectionPanel(null); setMenuOpen(open => !open); }}>
              <Icon><circle cx="12" cy="5" r="1" /><circle cx="12" cy="12" r="1" /><circle cx="12" cy="19" r="1" /></Icon>
            </button>
            {menuOpen && <div className="player-controls-menu" style={{ maxHeight: menuHeight }} role="dialog" aria-label={t("播放选项")}>
              {mobile && <>
                {onOpenDownloads && <button type="button" onClick={() => { setMenuOpen(false); onOpenDownloads(); }}>{t("下载管理")}</button>}
                {onQualityChange && <button type="button" onClick={() => toggleSelection('quality')}>{t("清晰度 · ")}{t(onlineQuality === 'auto' ? '自动' : onlineQuality === 'compat' ? '兼容' : onlineQuality.toUpperCase())}</button>}
                {onDecoderChange && <label>{t("解码方式")}<select value={decoderMode} disabled={decoderBusy} onChange={event => onDecoderChange(event.target.value)}>
                  <option value="auto">{t("自动（系统解码）")}</option>
                  <option value="software">{t("软件解码（CPU）")}</option>
                </select></label>}
                <button type="button" disabled={!available} onClick={() => { setMenuOpen(false); toggleFloating(); }}>{t(floating ? '退出画中画' : '画中画')}</button>
                {danmaku && <>
                  <button type="button" disabled={!danmaku.supported} aria-pressed={danmaku.enabled} onClick={danmaku.toggle}>{t(danmaku.enabled ? '关闭弹幕' : '开启弹幕')}</button>
                  <button type="button" onClick={() => { setMenuOpen(false); setDanmakuOpen(true); }}>{t("弹幕设置")}</button>
                </>}
                {onToggleCacheNext && <button type="button" aria-pressed={cacheNext} disabled={playbackSettingsBusy} onClick={onToggleCacheNext}>{t("缓存后续 2 集 · ")}{t(cacheNext ? '开' : '关')}</button>}
                {onToggleAutoNext && <button type="button" aria-pressed={autoNext} onClick={onToggleAutoNext}>{t("连播 · ")}{t(autoNext ? '开' : '关')}</button>}
                {onToggleAutoDelete && <button type="button" aria-pressed={autoDelete} disabled={playbackSettingsBusy} onClick={onToggleAutoDelete}>{t("看完自动删 · ")}{t(autoDelete ? '开' : '关')}</button>}
              </>}
              {!mobile && <label>{t("播放速度")}<select ref={speedRef} aria-label={t("播放速度")} value={rate} onChange={event => onRateChange(Number(event.target.value))}>
                {Array.from({ length: 11 }, (_, index) => 0.5 + index * 0.25).map(value => <option key={value} value={value}>{t(value)}×</option>)}
              </select></label>}
              <label className="player-picture-mode">{t("画面模式")}<select aria-label={t("画面模式")} aria-describedby="picture-mode-hint" value={pictureMode} onChange={event => onPictureModeChange(event.target.value)}>
                <option value="fit">{t("适应窗口")}</option>
                <option value="width">{t("保持宽度")}</option>
              </select></label>
              <span id="picture-mode-hint">{t(pictureMode === 'width' ? '按宽度显示，上下可能裁剪。按剧单独记忆。' : '完整显示，随窗口缩放。按剧单独记忆。')}</span>
              <label>{t("定时关闭")}<select aria-label={t("定时关闭")} value={sleepMinutes} onChange={event => setSleepMinutes(Number(event.target.value))}>
                <option value={0}>{t("关")}</option>
                <option value={15}>{t("15 分钟")}</option>
                <option value={30}>{t("30 分钟")}</option>
                <option value={60}>{t("60 分钟")}</option>
                <option value={90}>{t("90 分钟")}</option>
              </select></label>
              {enhancement && <VideoEnhancementControls enhancement={enhancement} available={available} />}
              {onOpenSettings && <button type="button" aria-label={t("播放设置")} onClick={() => { setMenuOpen(false); onOpenSettings(); }}>{t("播放设置")}</button>}
              {!mobile && SHORTCUT_ACTIONS.map(action => <span key={action.id}>{t(formatShortcut(shortcuts[action.id], t))}：{t(action.label)}</span>)}
            </div>}
          </div>
        </div>
      </div>
      </div>
    </div>
  );
}
