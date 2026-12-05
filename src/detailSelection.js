// Detail selection handoff (new shell, v2.0.0).
// Lets Discover / Library open the Detail view (HongguoDownload) with a specific
// series, without coupling the views. Consume-once: the Detail view takes the
// pending id when it activates and loads that series via its existing loader.
// Callers: setDetailSeries(seriesId) then onNavigate('download').
// Detail view: takeDetailSeries() on mount/activation (and/or subscribeDetailSeries).
let pendingSeriesId = null;
const listeners = new Set();

export function setDetailSeries(seriesId) {
  pendingSeriesId = seriesId == null ? null : String(seriesId);
  listeners.forEach((cb) => { try { cb(pendingSeriesId); } catch { /* ignore */ } });
}

export function getDetailSeries() {
  return pendingSeriesId;
}

// Returns the pending series id (if any) and clears it, so the Detail view consumes it once.
export function takeDetailSeries() {
  const id = pendingSeriesId;
  pendingSeriesId = null;
  return id;
}

export function subscribeDetailSeries(cb) {
  listeners.add(cb);
  return () => listeners.delete(cb);
}
