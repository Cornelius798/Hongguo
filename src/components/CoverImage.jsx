import React, { useState, useEffect, useRef, useCallback } from 'react';
import { toDisplayCover, isUsableCover, resolveCover, titlePlaceholderHue, titlePlaceholderInitial } from './coverImageModel.mjs';
import { requestCoverViaIpc, evictCoverViaIpc, hasCoverIpc } from './coverImageIpc.mjs';
import './CoverImage.css';

// 封面图（v3.0 Phase 3 接入主进程 cover-resolver）：
//  - App 封面可用（https 非 HEIC）时直接画，不额外发 IPC；
//  - App 封面是 HEIC 或空时，进视野后调 electronAPI.getCover 补封面——
//    主进程做严格匹配（剧名 + 季号 + 集数）与镜像详情页兜底，78 集这类
//    App 搜索给不出正确封面的情况由那一路兜底，渲染层不写特例；
//    拿到的是可直接给 <img src> 的地址（本地 file:// 优先，否则远端 https），
//    拿不到（空字符串）就只留占位图，绝不出现裂图；
//  - electronAPI.getCover 不可用时（非 Electron 预览环境）才走旧的
//    coverImageModel.mjs 渲染层路径兜底；该文件保留，不删；
//  - byteimg `.image` 后缀改写成 `.jpeg` 再显示（Chromium 解不了 HEIC 字节）；
//  - 图片加载失败时逐出死地址再试一次（带排除集，同一 URL 只逐出一次），
//    仍失败只留占位，绝不出现裂图小图标；
//  - 图片加载后淡入（缓存图用 complete 直接置位，避免 onLoad 不触发时一直透明）；
//  - 封面加载是异步的，先出占位再换真图，不阻塞页面打开；同一 seriesId
//    的并发请求在 coverImageIpc 层去重，滚动时不重复请求。
function CoverImage({ seriesId, cover, alt = '', eager = false, className = '', imgClassName = '',
  emptyClassName = '', placeholder = null, onResolved, imgProps = {}, title = '', episodeCount = 0,
  size = 'card' }) {
  const sid = String(seriesId || '');
  const initial = toDisplayCover(isUsableCover(cover) ? cover : '');
  const [src, setSrc] = useState(initial);
  const [loaded, setLoaded] = useState(false);
  const [mirrorTried, setMirrorTried] = useState(false);
  const [inView, setInView] = useState(eager);
  const rootRef = useRef(null);
  // 已确认加载失败的封面地址集：重试时绝不再原样返回，逼它换地址/换边缘。
  // 换剧或换封面时清空；20 秒重试定时器不清空，排除集要跨重试保留。
  const failedUrlsRef = useRef(new Set());
  const mirrorRetryTimerRef = useRef(null);
  // onResolved 由调用方内联传入时 identity 每渲染都变：只记最新回调，不进 effect 依赖，
  // 否则 effect 反复取消在途的镜像请求。
  const onResolvedRef = useRef(onResolved);
  onResolvedRef.current = onResolved;

  useEffect(() => {
    setSrc(toDisplayCover(isUsableCover(cover) ? cover : ''));
    setLoaded(false);
    setMirrorTried(false);
    failedUrlsRef.current = new Set();
    if (mirrorRetryTimerRef.current) { clearTimeout(mirrorRetryTimerRef.current); mirrorRetryTimerRef.current = null; }
  }, [cover, sid, title, episodeCount, size]);

  // 镜像失败后 20 秒自动再试一次（卡片仍在视野且仍无封面时）：用户网络一次抖动
  // 不应让卡片永久空白；清理定时器避免卸载后还 setState。
  useEffect(() => () => {
    if (mirrorRetryTimerRef.current) { clearTimeout(mirrorRetryTimerRef.current); mirrorRetryTimerRef.current = null; }
  }, []);

  // 列表懒加载：进视野（上下各放宽 200px）才去抓镜像详情页；没有 IntersectionObserver 时直接查。
  useEffect(() => {
    if (eager || inView || src) return undefined;
    const el = rootRef.current;
    if (!el || typeof IntersectionObserver === 'undefined') { setInView(true); return undefined; }
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) { setInView(true); observer.disconnect(); }
    }, { rootMargin: '200px' });
    observer.observe(el);
    return () => observer.disconnect();
  }, [eager, inView, src]);

  // 取封面链：首选主进程 cover-resolver（IPC）；无 IPC 的环境才走旧渲染层路径。
  // force 只对旧路径有意义（跳过它的镜像缓存）；IPC 一路靠 excludeUrls
  // 排除死地址，主进程的解析缓存本身只认未排除的命中。
  // 存量 cover 也传过去（storedCover）：主进程拿它派生无签名 byteimg 模板
  // 复活死封面——只认本季自己记下的旧地址，不可能贴错季；不传就没这条路。
  const resolveAnyCover = useCallback((force) => {
    const excluded = [...failedUrlsRef.current];
    if (hasCoverIpc()) {
      return requestCoverViaIpc(sid, { title, episodeCount, size, excludeUrls: excluded, storedCover: cover || '', allowLoose: true });
    }
    return resolveCover(sid, { title, episodeCount, force, excludeUrls: excluded });
  }, [sid, title, episodeCount, size, cover]);

  // 封面为空时补镜像封面；拿到后通知调用方（观看记录用来回填并持久化）。
  // 镜像拿不到时 20 秒后自动再试一次（仍在视野且仍无封面时），不让一次失败永久留白。
  useEffect(() => {
    if (src || !inView || mirrorTried || !sid) return undefined;
    let cancelled = false;
    setMirrorTried(true);
    resolveAnyCover(false).then((url) => {
      if (cancelled) return;
      if (!url) {
        mirrorRetryTimerRef.current = setTimeout(() => {
          mirrorRetryTimerRef.current = null;
          setMirrorTried(false);
        }, 20000);
        return;
      }
      setSrc(url);
      onResolvedRef.current?.(url);
    });
    return () => { cancelled = true; };
  }, [src, inView, mirrorTried, sid, resolveAnyCover]);

  const handleError = useCallback((event) => {
    const failed = event.currentTarget?.src || '';
    if (!failed || failedUrlsRef.current.has(failed)) return;
    failedUrlsRef.current.add(failed);
    // 死地址先逐出缓存（主进程 URL/字节缓存 + 渲染层旧镜像缓存），再强制重抓：
    // 否则重抓又命中同一条，卡片永远空白。同一 URL 只逐出一次（失败集守门），
    // 重抓带排除集，绝不原样返回、不无限循环重试。
    evictCoverViaIpc(sid, failed, { title, episodeCount });
    if (!mirrorTried && sid) {
      setMirrorTried(true);
      resolveAnyCover(true).then((url) => {
        // 拿不到可用地址就不重画，直接落占位；20 秒后自动再试一次。
        if (!url || url === failed || url === src) {
          setSrc('');
          mirrorRetryTimerRef.current = setTimeout(() => {
            mirrorRetryTimerRef.current = null;
            setMirrorTried(false);
          }, 20000);
          return;
        }
        setSrc(url);
        onResolvedRef.current?.(url);
      });
      return;
    }
    // 镜像封面本身也加载失败：不能就此留白——清掉并 20 秒后再试一次，
    // 否则一次网络抖动会让卡片永久空白（之前这里直接 setSrc('') 就停了）。
    // 已失败的地址留在排除集里，重试时不再原样返回。
    setSrc('');
    mirrorRetryTimerRef.current = setTimeout(() => {
      mirrorRetryTimerRef.current = null;
      setMirrorTried(false);
    }, 20000);
  }, [mirrorTried, sid, src, resolveAnyCover, title, episodeCount]);

  // 缓存图可能不触发 onLoad：挂载时已完整就直接置位，避免一直透明。
  const imgRef = useCallback((node) => {
    if (node && node.complete && node.naturalWidth > 0) setLoaded(true);
  }, []);

  // 有图时包装挂 .cover-image（块级 + 图片淡入）；空态时只用调用方的占位类，
  // 避免 .cover-image 的 display:block 盖掉占位自身的 flex/grid 居中。
  // 空封面占位：有剧名时用“色相＋剧名首字”（同剧永远同色），别留白；没剧名
  // 时才用调用方传的占位（胶片图标）。这只是空状态美化，不动匹配逻辑。
  const wrapperClass = src ? `cover-image ${className}`.trim() : `${className} ${emptyClassName}`.trim();
  const placeholderHue = titlePlaceholderHue(title);
  const placeholderInitial = titlePlaceholderInitial(title);
  return (
    <span ref={rootRef} className={wrapperClass}>
      {src ? (
        <img ref={imgRef} src={src} alt={alt} loading="lazy" onLoad={() => setLoaded(true)} onError={handleError}
          className={loaded ? `cover-image-loaded ${imgClassName}`.trim() : imgClassName} {...imgProps} />
      ) : placeholderHue !== null && placeholderInitial ? (
        <span className="cover-title-placeholder" style={{ backgroundColor: `hsl(${placeholderHue} 45% 32%)` }} aria-hidden="true">{placeholderInitial}</span>
      ) : placeholder}
    </span>
  );
}

export default CoverImage;
