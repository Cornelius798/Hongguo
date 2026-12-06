import { t, useLanguage } from './i18n';
// 红果短剧：版本及发行状态见 package.json 和 docs/release-6.4.md。
import React, { useState, useEffect, useLayoutEffect, useRef, useCallback } from 'react';
import { Film, Download, Settings, Play, Home, Search, Clock, User, Heart, Flame } from './components/icons';
import HongguoDownload from './components/HongguoDownload';
import DownloadManager from './components/DownloadManager';
import SettingsPage from './components/Settings';
import Player from './components/Player';
import WindowControls from './components/WindowControls';
import Browse from './components/Browse';
import PageMenu from './components/PageMenu';
import WatchHistory from './components/WatchHistory';
import { initializeTheme } from './theme';
import useStealthWindow from './components/useStealthWindow';
import './components/StealthWindow.css';
import DramaFeed from './components/DramaFeed';
import ReleaseCalendar from './components/ReleaseCalendar';
import AccountManagement from './components/AccountManagement';
import { reportCodecCapability } from './codec-probe';

// NavigationView 式主导航：group 只决定侧边栏分组，id / 路由与各视图 props 一律不变。
const MENU = [
  { id: 'browse', label: '发现短剧', icon: Home, group: 'content' },
  { id: 'feed', label: '热播推荐', icon: Flame, group: 'content' },
  { id: 'download', label: '搜索与下载', icon: Search, group: 'content' },
  { id: 'player', label: '我的剧库', icon: Play, group: 'library' },
  { id: 'history', label: '观看记录', icon: Clock, group: 'library' },
  { id: 'calendar', label: '收藏与上新', icon: Heart, group: 'library' },
  { id: 'manager', label: '下载管理', icon: Download, group: 'library' },
  { id: 'account', label: '红果账号', icon: User, group: 'library' },
  { id: 'settings', label: '设置', icon: Settings, group: 'system' },
];

const SIDEBAR_GROUPS = [
  { id: 'content', label: '内容' },
  { id: 'library', label: '我的' },
];

export default function App({ platformPages = {} }) {
  useLanguage();
  const mobile = window.electronAPI.platform === 'android';
  const [moreOpen, setMoreOpen] = useState(false);
  const navigationHistory = useRef(['browse']);
  const backNavigation = useRef(false);
  useEffect(() => { if (mobile) console.info('HG:shared-react:ready'); }, [mobile]);
  const { stealthMode, toggleStealth, stealthError } = useStealthWindow();
  const [wakeRegionFocus, setWakeRegionFocus] = useState(0);
  const [wakeSettingsOpening, setWakeSettingsOpening] = useState(false);
  useLayoutEffect(() => initializeTheme(), []);
  const [layout, setLayout] = useState('landscape');
  const [layoutBusy, setLayoutBusy] = useState(false);
  const [actionsHidden, setActionsHidden] = useState(false);
  const [borderless, setBorderless] = useState(false);
  const [episodesOpen, setEpisodesOpen] = useState(false);
  const [alwaysOnTop, setAlwaysOnTop] = useState(false);
  const [pinBusy, setPinBusy] = useState(false);
  // 无边框窗口：最大化状态（最大化/还原图标切换）。
  const [isMaximized, setIsMaximized] = useState(false);
  // 圆角窗口：全屏时四角也要归零，与最大化共用同一处理。
  const [isFullscreen, setIsFullscreen] = useState(false);
  const layoutLock = useRef(false);
  const [page, setPage] = useState('browse');
  const pageRef = useRef('browse');
  // 独立播放页：点播放进入（只剩播放器），返回键回到剧库视图。
  const [watchMode, setWatchMode] = useState(false);
  const calendarRequest = useRef(0);
  const calendarOpeningRef = useRef(false);
  const [calendarOpening, setCalendarOpening] = useState('');
  const [visited, setVisited] = useState(['browse']);
  const [storageError, setStorageError] = useState('');
  const [appInfo, setAppInfo] = useState(null); // { version, brand, appName }
  const [playerMounted, setPlayerMounted] = useState(false);
  const floatingPlayer = useRef(false);
  const setFloatingPlayer = useCallback(value => { floatingPlayer.current = value; }, []);
  const [playerTarget, setPlayerTarget] = useState(null); // 浏览页点播 -> 播放页选中
  // 顶栏搜索框：输入留在壳里，提交后路由到搜索页并把关键词递过去。
  const [searchQuery, setSearchQuery] = useState('');
  const rememberPlayerSeries = useCallback((seriesId) => {
    // 保留命令时间戳避免重复初始化；重新挂载时只按当前系列的最新断点恢复。
    setPlayerTarget(target => ({ seriesId, resume: true, autoplay: false, ts: target?.ts }));
  }, []);

  useEffect(() => {
    window.electronAPI.getWindowLayout?.().then(setLayout);
    window.electronAPI.getAlwaysOnTop?.().then(setAlwaysOnTop);
    window.electronAPI.isWindowMaximized?.().then(value => { if (typeof value === 'boolean') setIsMaximized(value); }).catch(() => {});
    window.electronAPI.isWindowFullscreen?.().then(value => { if (typeof value === 'boolean') setIsFullscreen(value); }).catch(() => {});
    window.electronAPI.getAppInfo().then((info) => {
      setAppInfo(info);
    });
    // 编解码自适应：启动时探 H.264/HEVC 原生解码能力报给主进程选流用；
    // 未探到之前主进程按“都可播”处理，现有行为不变。
    if (typeof reportCodecCapability === 'function') reportCodecCapability();
  }, []);

  // 最大化状态变化（标题栏双击、Win+↑ 等）回推渲染进程，切换最大化/还原图标。
  useEffect(() => {
    if (!window.electronAPI.onWindowMaximizeChanged) return undefined;
    return window.electronAPI.onWindowMaximizeChanged(setIsMaximized);
  }, []);

  // 全屏状态变化回推渲染进程（与最大化同理）。
  useEffect(() => {
    if (!window.electronAPI.onWindowFullscreenChanged) return undefined;
    return window.electronAPI.onWindowFullscreenChanged(setIsFullscreen);
  }, []);

  // 圆角窗口：最大化、全屏或真正放视频时四角归零，避免四角露底；其余状态保持圆角。
  // 播放页（page === 'player' && watchMode）改直角：视频硬件层圆角黑线修了三轮未果，播放页不再用圆角；
  // 注意侧栏“我的剧库”也是 page === 'player'，但 watchMode 为 false、是剧库视图（主界面），必须保持圆角；
  // 只有点播放进 watch-mode 才算真正放视频。切页或退出 watch-mode 时 effect 重跑去掉 window-square，自动恢复圆角。
  // 测试桩里的 document 可能没有 documentElement/classList，这里只做有就切、没有就跳过。
  useEffect(() => {
    if (typeof document === 'undefined') return;
    document.documentElement?.classList?.toggle('window-square', isMaximized || isFullscreen || (page === 'player' && watchMode));
  }, [isMaximized, isFullscreen, page, watchMode]);

  // 无边框窗口控制：关闭只发关闭请求，播放页回主界面、主界面关应用由主进程决定。
  const minimizeWindow = () => { window.electronAPI.minimizeWindow?.(); };
  const toggleMaximizeWindow = () => { window.electronAPI.toggleMaximizeWindow?.().then(value => { if (typeof value === 'boolean') setIsMaximized(value); }).catch(() => {}); };
  const closeWindow = () => { window.electronAPI.closeWindow?.(); };
  // 置顶切换：主界面顶栏按钮与播放页顶栏钉子共用同一状态与同一处理。
  const toggleAlwaysOnTop = useCallback(async () => {
    if (pinBusy) return;
    setPinBusy(true);
    try { setAlwaysOnTop(await window.electronAPI.setAlwaysOnTop(!alwaysOnTop)); }
    catch { setStorageError('置顶切换失败，请重试。'); }
    finally { setPinBusy(false); }
  }, [pinBusy, alwaysOnTop]);

  useEffect(() => window.electronAPI.onStorageError?.((data) => {
    setStorageError(data === null ? '' : data?.error || '数据保存失败，请检查磁盘空间和目录权限后重试。');
  }), []);

  // 主进程发来的导航指令（例如浏览页点「立即播放」）
  useEffect(() => {
    if (!window.electronAPI.onNavigate) return undefined;
    return window.electronAPI.onNavigate((data) => {
      if (!data || !data.page) return;
      if (data.payload) setPlayerTarget({ ...data.payload, ts: Date.now() });
      navigate(data.page);
      // 点播放进来的才进独立播放页；点侧边栏“我的剧库”只进剧库视图。
      if (data.page === 'player' && data.payload) setWatchMode(true);
    });
  }, []);

  // 播放页状态回推主进程：窗口 X 在播放页回主界面、主界面正常关闭。
  useEffect(() => {
    window.electronAPI.setWatchMode?.(watchMode);
  }, [watchMode]);

  // 主进程要求退出播放页（播放页点了窗口 X）：回主界面，不关应用。
  // 只 setWatchMode(false) 不够：page 还是 'player'，window-square 不会去掉，
  // 主界面会一直是直角；必须 navigate 回主界面页（默认 browse），page 离开
  // 'player' 后 effect 重跑去掉 window-square，圆角恢复。
  useEffect(() => {
    if (!window.electronAPI.onExitWatchRequest) return undefined;
    return window.electronAPI.onExitWatchRequest(() => { setWatchMode(false); navigate('browse'); });
  }, []);

  const navigate = (nextPage) => {
    setMoreOpen(false);
    // 切页即退出独立播放：侧边栏点“我的剧库”是剧库视图，点播放才由 onNavigate 再进播放页。
    setWatchMode(false);
    if (mobile && nextPage !== pageRef.current) {
      if (!backNavigation.current) navigationHistory.current.push(nextPage);
      backNavigation.current = false;
    }
    if (nextPage !== pageRef.current) {
      calendarRequest.current++;
      calendarOpeningRef.current = false;
      setCalendarOpening('');
      pageRef.current = nextPage;
    }
    if (nextPage === 'player' || (nextPage === 'feed' && !floatingPlayer.current)) setPlayerMounted(nextPage === 'player');
    setVisited((pages) => pages.includes(nextPage) ? pages : [...pages, nextPage]);
    setPage(nextPage);
  };

  // 播放页的 X：退出独立播放、回主界面并暂停，绝不关窗口（暂停由 Player 在
  // watchMode 翻 false 时做）。真正退出软件只走主窗口顶栏的 closeWindow。
  // 不经过 window.close()，也就不再依赖主进程 watch-close-guard 的
  // watch-mode-changed 同步——那条 IPC 竞态就是“偶尔点 X 直接关软件”的根因。
  const exitWatchMode = () => { setWatchMode(false); navigate('browse'); };

  // 顶栏搜索不改搜索视图接口：经 DOM 把关键词递给搜索页已有的关键词输入框
  //（input[list="local-search-suggestions"]），填入后另起一拍回车触发其自有搜索。
  // 找不到输入框时只完成路由，关键词仍留在顶栏搜索框里，不丢。
  const forwardHeaderQuery = (query) => {
    let attempts = 0;
    const fill = () => {
      attempts += 1;
      let input = null;
      try { input = document.querySelector('input[list="local-search-suggestions"]'); } catch { input = null; }
      if (!input) { if (attempts < 10) setTimeout(fill, 100); return; }
      try {
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
        setter?.call(input, query);
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.focus();
        setTimeout(() => {
          try { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })); } catch { /* 搜索页已打开，用户可手动回车 */ }
        }, 120);
      } catch { /* 搜索页已打开，关键词仍在顶栏搜索框里 */ }
    };
    setTimeout(fill, 80);
  };

  const submitHeaderSearch = (event) => {
    event.preventDefault();
    const query = searchQuery.trim();
    navigate('download');
    if (query) forwardHeaderQuery(query);
  };

  useEffect(() => {
    if (!mobile) return;
    window.appBack = () => {
      if (document.fullscreenElement) { document.exitFullscreen().catch(() => {}); return true; }
      if (moreOpen) { setMoreOpen(false); return true; }
      if (episodesOpen) { setEpisodesOpen(false); return true; }
      if (watchMode) { setWatchMode(false); return true; }
      if ([...document.querySelectorAll('[role="dialog"], .browse-drawer, .proxy-modal, .player-confirm')].some(element => element.getClientRects().length)) {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); return true;
      }
      if (navigationHistory.current.length > 1) {
        navigationHistory.current.pop(); backNavigation.current = true;
        navigate(navigationHistory.current.at(-1)); return true;
      }
      return false;
    };
    return () => { delete window.appBack; };
  }, [mobile, moreOpen, episodesOpen, watchMode]);

  const renderPage = (id) => {
    switch (id) {
      case 'browse':
        return <Browse active={page === id} onNavigate={navigate} />;
      case 'player':
        return playerMounted ? <Player portrait={layout === 'portrait'} episodesOpen={episodesOpen} setEpisodesOpen={setEpisodesOpen} actionsHidden={actionsHidden || (borderless && layout === 'portrait')} active={page === id} target={playerTarget} onSeriesSelected={rememberPlayerSeries} onFloatingChange={setFloatingPlayer} onNavigate={navigate} watchMode={watchMode} onEnterWatch={() => setWatchMode(true)} onExitWatch={exitWatchMode} isMaximized={isMaximized} onMinimizeWindow={minimizeWindow} onToggleMaximizeWindow={toggleMaximizeWindow} onCloseWindow={closeWindow} alwaysOnTop={alwaysOnTop} onToggleAlwaysOnTop={toggleAlwaysOnTop} pinBusy={pinBusy} /> : null;
      case 'feed':
        return page === 'feed' ? <DramaFeed onNavigate={navigate} /> : null;
      case 'calendar':
        return <ReleaseCalendar opening={calendarOpening} active={page === id} onPlay={async ({ seriesId }) => {
          if (pageRef.current !== 'calendar' || calendarOpeningRef.current) return;
          const version = ++calendarRequest.current;
          calendarOpeningRef.current = true;
          setCalendarOpening(seriesId);
          try {
            const payload = { seriesId, resume: true };
            let result = await window.electronAPI.playSeries(payload);
            if (version !== calendarRequest.current) return;
            if (!result?.success && result?.code === 'SERIES_NOT_FOUND') {
              const resolved = await window.electronAPI.searchResolve(seriesId);
              if (version !== calendarRequest.current) return;
              if (!resolved?.success) throw new Error(resolved?.error || '加载剧集失败，请重试');
              result = await window.electronAPI.playSeries(payload);
            }
            if (!result?.success) throw new Error(result?.error || '打开播放失败，请重试');
          } catch (error) {
            if (version === calendarRequest.current) setStorageError(error.message);
          } finally {
            if (version === calendarRequest.current) { calendarOpeningRef.current = false; setCalendarOpening(''); }
          }
        }} />;
      case 'history':
        return <WatchHistory active={page === id} onNavigate={navigate} />;
      case 'account':
        return <AccountManagement active={page === id} />;
      case 'manager':
        return <DownloadManager active={page === id} onNavigate={navigate} />;
      case 'settings':
        if (platformPages.settings) return React.createElement(platformPages.settings, { active: page === id, appInfo });
        return <SettingsPage active={page === id} preview={appInfo?.preview} appInfo={appInfo} wakeRegionFocus={wakeRegionFocus} />;
      case 'download':
      default:
        return <HongguoDownload active={page === id} onNavigate={navigate} />;
    }
  };

  const toggleLayout = async () => {
    if (layoutLock.current) return;
    layoutLock.current = true;
    setLayoutBusy(true);
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      const mode = layout === 'portrait' ? 'landscape' : 'portrait';
      const result = await window.electronAPI.setWindowLayout(mode);
      if (!result.success) throw new Error(result.error);
      setLayout(result.mode);
    } catch (error) {
      setStorageError(error.message || '切换失败，请重试。');
    } finally {
      layoutLock.current = false;
      setLayoutBusy(false);
    }
  };

  const isMac = appInfo?.platform === 'darwin' || (!appInfo?.platform && /Mac/.test(navigator.platform));
  const currentPage = MENU.find((item) => item.id === page);

  const renderSidebarItem = (item) => {
    const Icon = item.icon;
    return (
      <button key={item.id} className={`sidebar-item ${page === item.id ? 'active' : ''}`}
        aria-current={page === item.id ? 'page' : undefined} onClick={() => navigate(item.id)}>
        <Icon size={19} /><span>{t(item.label)}</span>
      </button>
    );
  };

  return (
    <div className={`app-layout ${mobile ? 'platform-android' : ''} ${stealthMode ? 'stealth-mode' : ''} ${isMac ? 'platform-mac' : ''} layout-${layout} ${page === 'player' ? 'player-focused' : ''} ${watchMode ? 'watch-focused' : ''} ${borderless && page === 'player' && layout === 'portrait' ? 'player-borderless' : ''}`}>
      <aside className="sidebar" aria-label={t("主导航")}>
        <div className="sidebar-window-drag" aria-hidden="true" />
        <div className="sidebar-brand">
          <div className="logo"><Play size={24} /></div>
          <div className="brand-text">{t(appInfo?.appName || '红果短剧')}</div>
        </div>
        <nav className="sidebar-menu">
          {SIDEBAR_GROUPS.map((group) => (
            <div className="sidebar-group" key={group.id}>
              <div className="sidebar-group-label">{t(group.label)}</div>
              {MENU.filter((item) => item.group === group.id).map(renderSidebarItem)}
            </div>
          ))}
        </nav>
        <div className="sidebar-footer">
          <button className={`sidebar-item ${page === 'settings' ? 'active' : ''}`}
            aria-current={page === 'settings' ? 'page' : undefined} onClick={() => navigate('settings')}>
            <Settings size={19} /><span>{t("设置")}</span>
          </button>
          <div className="footer-note"><span>{t(appInfo?.preview ? '功能预览' : '红果短剧')}</span><span>{t(appInfo?.version ? `v${appInfo.version.replace(/^(\d+\.\d+)\.0$/, '$1')}` : '')}</span></div>
        </div>
      </aside>
      <div className="main-wrapper">
        <header className="window-toolbar">
          {mobile ? <><button className="mobile-back btn btn-outline btn-sm" aria-label={t("返回上一页")} onClick={() => window.appBack?.()}>{t("返回")}</button><h1 className="toolbar-location">{t(currentPage?.label)}</h1></> : <span className="toolbar-location">{t(currentPage?.label)}</span>}
          {page === 'player' && layout === 'portrait' && <PageMenu items={MENU} page={page} onNavigate={navigate} />}
          {!mobile && (
            <form className="nav-search" role="search" onSubmit={submitHeaderSearch}>
              <Search size={15} />
              <input className="nav-search-input" type="search" enterKeyHint="search"
                value={searchQuery} onChange={(event) => setSearchQuery(event.target.value)}
                placeholder={t('搜索剧名…')} aria-label={t('搜索剧名')} />
              {searchQuery && <button type="button" className="nav-search-clear" aria-label={t('清除搜索')} onClick={() => setSearchQuery('')}>×</button>}
            </form>
          )}
          <div className="toolbar-actions">
            {!mobile && page === 'player' && <button className="btn btn-outline btn-sm" onClick={() => { setEpisodesOpen(false); toggleStealth(true); }} title={t("小窗置顶播放并在支持的系统上跨虚拟桌面可见；鼠标移开时暂停隐藏，移回继续；Esc 退出")}>{t("小窗模式")}</button>}
            {!mobile && page === 'player' && layout === 'portrait' && <button className="btn btn-outline btn-sm portrait-episodes-toggle" aria-expanded={episodesOpen}
              aria-controls="player-episode-panel" onClick={() => setEpisodesOpen(open => !open)}>{t(episodesOpen ? '收起选集' : '选集')}</button>}
            {page === 'player' && <button className="btn btn-outline btn-sm player-actions-toggle" aria-pressed={actionsHidden || borderless && layout === 'portrait'}
              onClick={() => {
                if (borderless && layout === 'portrait') { setBorderless(false); setActionsHidden(false); }
                else setActionsHidden(hidden => !hidden);
              }}>{t(actionsHidden || borderless && layout === 'portrait' ? '显示按钮' : '隐藏按钮')}</button>}
            {page === 'player' && layout === 'portrait' && <button className="btn btn-outline btn-sm borderless-toggle" aria-pressed={borderless}
              onClick={() => setBorderless(value => !value)}>{t(borderless ? '恢复边框' : '去掉边框')}</button>}
            <button className="btn btn-outline btn-sm pin-toggle" aria-pressed={alwaysOnTop} disabled={pinBusy}
              aria-label={t(alwaysOnTop ? '取消置顶' : '置顶')} title={t(alwaysOnTop ? '取消置顶' : '置顶')}
              onClick={toggleAlwaysOnTop}><svg width="17" height="17" viewBox="0 0 24 24" fill={alwaysOnTop ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M8 3h8l-1 6 4 4v2H5v-2l4-4-1-6Z" /><path d="M12 15v6" /></svg></button>
            <button className="btn btn-outline btn-sm layout-toggle" onClick={toggleLayout}
              disabled={layoutBusy} aria-pressed={layout === 'portrait'}
              aria-label={t(layout === 'portrait' ? '切换横屏版' : '切换竖屏版')}
              title={t(layout === 'portrait' ? '恢复横屏窗口与布局' : '切换竖屏窗口，放大竖屏视频')}>
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" aria-hidden="true">
                {layout === 'portrait' ? <rect x="3" y="6" width="18" height="12" rx="2" /> : <rect x="6" y="3" width="12" height="18" rx="2" />}
              </svg>
              {t(layoutBusy ? '切换中…' : layout === 'portrait' ? '横屏版' : '竖屏版')}
            </button>
          </div>
          <WindowControls className="toolbar-window-controls" isMaximized={isMaximized} onMinimize={minimizeWindow} onToggleMaximize={toggleMaximizeWindow} onClose={closeWindow} />
        </header>
        <nav className="compact-navigation" aria-label={t("竖屏导航")}>
          {MENU.map((item) => {
            const Icon = item.icon;
            return <button key={item.id} aria-current={page === item.id ? 'page' : undefined}
              onClick={() => navigate(item.id)} title={t(item.label)}><Icon size={18} /><span>{t(item.label)}</span></button>;
          })}
        </nav>
        {stealthMode && <div className="stealth-toolbar"><span>{t("移开暂停隐藏 · 移回继续")}</span><div className="stealth-toolbar-actions">
          <button className="btn btn-outline btn-sm" disabled={wakeSettingsOpening} onClick={async () => {
            if (wakeSettingsOpening) return;
            setWakeSettingsOpening(true);
            try {
              const result = await window.electronAPI.setStealthMode(false);
              if (!result?.success) throw new Error(result?.error || '小窗切换失败，请重试');
              setWakeRegionFocus(value => value + 1);
              navigate('settings');
            } catch (error) { setStorageError(error.message || '小窗切换失败，请重试'); }
            finally { setWakeSettingsOpening(false); }
          }}>{t('设置唤醒区域')}</button>
          <button className="btn btn-outline btn-sm" disabled={wakeSettingsOpening} onClick={() => toggleStealth(false)}>{t("退出小窗")}</button>
        </div></div>}
        {stealthError && <div className="app-storage-error" role="alert">{t(stealthError)}</div>}
        {storageError && <div className="app-storage-error" role="alert"><span>{t(storageError)}</span><button className="btn btn-outline btn-sm" onClick={() => setStorageError('')}>{t("关闭提示")}</button></div>}
        {visited.map((id) => <main className="main-content" data-page={id} hidden={page !== id} key={id}>{renderPage(id)}</main>)}
        {mobile && <nav className="mobile-navigation" aria-label={t("手机主导航")}>
          {MENU.filter(item => ['browse','download','player','history'].includes(item.id)).map(item => {
            const Icon = item.icon;
            return <button key={item.id} aria-current={page === item.id ? 'page' : undefined} onClick={() => navigate(item.id)}><Icon size={21} /><span>{t(({ browse: '发现', download: '搜索', player: '剧库', history: '记录' })[item.id])}</span></button>;
          })}
          <button aria-expanded={moreOpen} onClick={() => setMoreOpen(value => !value)}><Settings size={21} /><span>{t("更多")}</span></button>
        </nav>}
        {mobile && moreOpen && <div className="mobile-more-mask" onClick={() => setMoreOpen(false)}><section className="mobile-more" role="dialog" aria-modal="true" aria-label={t("更多功能")} onClick={event => event.stopPropagation()}>
          <h2>{t("更多功能")}</h2>
          {MENU.filter(item => !['browse','download','player','history'].includes(item.id)).map(item => {
            const Icon = item.icon; return <button key={item.id} onClick={() => navigate(item.id)}><Icon size={21} /><span>{t(item.label)}</span></button>;
          })}
          <button className="btn btn-outline" onClick={() => setMoreOpen(false)}>{t("关闭")}</button>
        </section></div>}
      </div>
    </div>
  );
}
