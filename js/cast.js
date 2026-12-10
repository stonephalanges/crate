// Chromecast (experimental).
// Loads Google's Cast sender tools, finds Chromecasts and speakers on your
// network, and lets the player hand playback to one. The Chromecast downloads
// each song straight from Google Drive (using a temporary sign-in token in the
// address), and Crate acts as the remote. Everything here stays out of the way
// when no Chromecast is around, and does nothing on browsers without Cast.
import { emit, ls, toast } from './util.js';

const SDK = 'https://www.gstatic.com/cv/js/sender/v1/cast_sender.js?loadCastFramework=1';

// state: 'idle' (not connected), 'connecting', 'connected'
export const Cast = { enabled: ls.get('cast', false), ready: false, devices: false, state: 'idle', device: '', loadedId: '' };
export const casting = () => Cast.state === 'connected';
export const castVisible = () => Cast.enabled && Cast.ready && (Cast.devices || Cast.state !== 'idle');

let ctx = null, player = null, ctl = null, loading = false;
let H = {};                       // callbacks from the player
let lastT = 0, lastD = 0, prevState = 'IDLE';
export const setCastHandlers = (h) => { H = h; };

export function setCastEnabled(on) {
  Cast.enabled = !!on;
  ls.set('cast', Cast.enabled);
  if (Cast.enabled) initCast();
  else if (casting()) endCast();
  emit('cast', Cast);
}

export function initCast() {
  if (!Cast.enabled || Cast.ready || loading || typeof document === 'undefined') return;
  if (!window.isSecureContext) return;
  loading = true;
  window.__onGCastApiAvailable = (ok) => { if (ok) setup(); };
  const s = document.createElement('script');
  s.src = SDK;
  s.async = true;
  s.onerror = () => { loading = false; };
  document.head.append(s);
}

function setup() {
  try {
    const f = window.cast.framework, c = window.chrome.cast;
    ctx = f.CastContext.getInstance();
    ctx.setOptions({ receiverApplicationId: c.media.DEFAULT_MEDIA_RECEIVER_APP_ID, autoJoinPolicy: c.AutoJoinPolicy.ORIGIN_SCOPED });
    player = new f.RemotePlayer();
    ctl = new f.RemotePlayerController(player);
    ctx.addEventListener(f.CastContextEventType.CAST_STATE_CHANGED, (e) => castState(e.castState));
    ctx.addEventListener(f.CastContextEventType.SESSION_STATE_CHANGED, (e) => sessionState(e.sessionState));
    ctl.addEventListener(f.RemotePlayerEventType.ANY_CHANGE, (e) => remoteChanged(e.field));
    Cast.ready = true;
    castState(ctx.getCastState?.());
    emit('cast', Cast);
  } catch (err) {
    console.warn('Chromecast unavailable', err);
  }
}

function castState(s) {
  Cast.devices = !!s && s !== 'NO_DEVICES_AVAILABLE';
  if (s === 'CONNECTING') Cast.state = 'connecting';
  else if (s === 'CONNECTED') Cast.state = 'connected';
  else if (Cast.state !== 'connected' || s === 'NOT_CONNECTED' || s === 'NO_DEVICES_AVAILABLE') Cast.state = 'idle';
  emit('cast', Cast);
}

function deviceName() {
  try { return ctx.getCurrentSession()?.getCastDevice()?.friendlyName || ''; } catch { return ''; }
}

function sessionState(s) {
  if (s === 'SESSION_STARTED' || s === 'SESSION_RESUMED') {
    Cast.state = 'connected';
    Cast.device = deviceName();
    // After a reload the Chromecast may still be playing something: note which song, so Crate can pick it up.
    const m = /\/files\/([^/?]+)/.exec(player?.mediaInfo?.contentId || '');
    Cast.loadedId = s === 'SESSION_RESUMED' && m ? decodeURIComponent(m[1]) : '';
    lastT = player?.currentTime || 0; lastD = player?.duration || 0;
    emit('cast', Cast);
    H.onStart?.({ resumed: s === 'SESSION_RESUMED', mediaId: Cast.loadedId });
    if (s === 'SESSION_RESUMED' && Cast.loadedId && player) {
      prevState = player.playerState || 'IDLE';
      H.onState?.({ playing: prevState === 'PLAYING' || prevState === 'BUFFERING', state: prevState });
      H.onTime?.(lastT, lastD);
    }
  } else if (s === 'SESSION_ENDED') {
    const wasConnected = Cast.state === 'connected';
    Cast.state = 'idle'; Cast.device = ''; Cast.loadedId = '';
    emit('cast', Cast);
    if (wasConnected) H.onEnd?.({ t: lastT });
  } else if (s === 'SESSION_START_FAILED') {
    Cast.state = 'idle';
    emit('cast', Cast);
    toast('Couldn’t connect to the Chromecast.');
  }
}

function remoteChanged(field) {
  if (!player || !casting()) return;
  if (field === 'currentTime' || field === 'duration') {
    lastT = player.currentTime || 0; lastD = player.duration || 0;
    H.onTime?.(lastT, lastD);
    return;
  }
  if (field === 'playerState' || field === 'isPaused') {
    const st = player.playerState;
    const playing = st === 'PLAYING' || st === 'BUFFERING';
    if (st === 'IDLE') {
      let reason = '';
      try { reason = ctx.getCurrentSession()?.getMediaSession()?.idleReason || ''; } catch {}
      // The Chromecast accepted the song but could not play it (for example, it couldn't download it).
      if (reason === 'ERROR') { prevState = st; Cast.loadedId = ''; H.onError?.({ reason }); return; }
      // A song finished by itself (not replaced by another load).
      if (prevState !== 'IDLE' && (reason === 'FINISHED' || (!reason && lastD && lastT >= lastD - 1.5))) { prevState = st; Cast.loadedId = ''; H.onEnded?.(); return; }
    }
    prevState = st;
    H.onState?.({ playing, state: st });
  }
}

// ── Controls ──
export const castHas = (id) => casting() && !!Cast.loadedId && Cast.loadedId === id;
export const castTime = () => ({ t: lastT, d: lastD });

// Starts a song on the Chromecast. Resolves true when it was accepted.
export async function castLoad({ id, url, mime, title, artist, album, at = 0, autoplay = true }) {
  const session = ctx?.getCurrentSession?.();
  if (!session) return false;
  try {
    const c = window.chrome.cast;
    const info = new c.media.MediaInfo(url, mime || 'audio/mpeg');
    info.streamType = c.media.StreamType.BUFFERED;
    const md = new c.media.MusicTrackMediaMetadata();
    md.title = title || ''; md.artist = artist || ''; md.albumName = album || '';
    info.metadata = md;
    const req = new c.media.LoadRequest(info);
    req.autoplay = !!autoplay;
    req.currentTime = at || 0;
    // Reset before sending, so the state changes the Chromecast reports while loading aren't lost.
    prevState = 'IDLE'; lastT = at || 0; lastD = 0; Cast.loadedId = id;
    const err = await session.loadMedia(req);
    if (err) { Cast.loadedId = ''; return false; }
    return true;
  } catch (e) {
    console.warn('Cast load failed', e);
    return false;
  }
}
export function castPlay() { if (player?.isPaused) ctl.playOrPause(); }
export function castPause() { if (player && !player.isPaused) ctl.playOrPause(); }
export function castSeek(s) { if (!player) return; player.currentTime = Math.max(0, s); ctl.seek(); lastT = Math.max(0, s); }
export function castVolume(v) { if (!player) return; player.volumeLevel = Math.max(0, Math.min(1, v)); ctl.setVolumeLevel(); }

export async function requestCast() {
  if (!ctx) return;
  if (casting()) return;
  try {
    const err = await ctx.requestSession();
    if (err && err !== 'cancel') toast('Couldn’t connect to the Chromecast.');
  } catch { /* closed the picker */ }
}
export function endCast() {
  try { ctx?.endCurrentSession?.(true); } catch { /* already gone */ }
}
