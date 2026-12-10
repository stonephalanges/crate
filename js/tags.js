// Reads title/artist/album/track/disc/year/genre, duration, cover art and
// lyrics from the start of an audio file, fetching extra byte ranges only when
// needed. Supports ID3v2.2–2.4 (MP3, also inside WAV/AIFF), FLAC, MP4/M4A,
// Ogg Vorbis/Opus and WAV INFO.

const d8 = new TextDecoder('utf-8');
const d16le = new TextDecoder('utf-16le');
const d16be = new TextDecoder('utf-16be');
const dl1 = new TextDecoder('windows-1252');

const GENRES = ('Blues|Classic Rock|Country|Dance|Disco|Funk|Grunge|Hip-Hop|Jazz|Metal|New Age|Oldies|Other|Pop|R&B|Rap|' +
  'Reggae|Rock|Techno|Industrial|Alternative|Ska|Death Metal|Pranks|Soundtrack|Euro-Techno|Ambient|Trip-Hop|Vocal|' +
  'Jazz+Funk|Fusion|Trance|Classical|Instrumental|Acid|House|Game|Sound Clip|Gospel|Noise|Alternative Rock|Bass|Soul|' +
  'Punk|Space|Meditative|Instrumental Pop|Instrumental Rock|Ethnic|Gothic|Darkwave|Techno-Industrial|Electronic|' +
  'Pop-Folk|Eurodance|Dream|Southern Rock|Comedy|Cult|Gangsta|Top 40|Christian Rap|Pop/Funk|Jungle|Native American|' +
  'Cabaret|New Wave|Psychedelic|Rave|Showtunes|Trailer|Lo-Fi|Tribal|Acid Punk|Acid Jazz|Polka|Retro|Musical|' +
  'Rock & Roll|Hard Rock').split('|');

const str = (u, s, e) => { let o = ''; for (let i = s; i < e && i < u.length; i++) o += String.fromCharCode(u[i]); return o; };
const u32 = (u, o) => ((u[o] << 24) >>> 0) + (u[o + 1] << 16) + (u[o + 2] << 8) + u[o + 3];
const u24 = (u, o) => (u[o] << 16) + (u[o + 1] << 8) + u[o + 2];
const u32le = (u, o) => u[o] + (u[o + 1] << 8) + (u[o + 2] << 16) + ((u[o + 3] << 24) >>> 0);
const u64le = (u, o) => u32le(u, o) + u32le(u, o + 4) * 2 ** 32;
const synch = (u, o) => (u[o] << 21) | (u[o + 1] << 14) | (u[o + 2] << 7) | u[o + 3];

function indexOf(u, s, from = 0, to = u.length) {
  const c0 = s.charCodeAt(0);
  outer: for (let i = from; i <= to - s.length; i++) {
    if (u[i] !== c0) continue;
    for (let j = 1; j < s.length; j++) if (u[i + j] !== s.charCodeAt(j)) continue outer;
    return i;
  }
  return -1;
}

import { decodeEntities } from './util.js';

const clean = (s) => decodeEntities(String(s || '').replace(/\uFEFF/g, '').replace(/\0+$/, '').trim());
const intOf = (s) => { const n = parseInt(String(s || ''), 10); return Number.isFinite(n) && n > 0 ? n : 0; };
const yearOf = (s) => { const m = String(s || '').match(/\b(1[89]\d\d|20\d\d)\b/); return m ? +m[1] : 0; };
function genreOf(s) {
  s = clean(s);
  const m = s.match(/^\((\d+)\)(.*)$/);
  if (m) return clean(m[2]) || GENRES[+m[1]] || '';
  if (/^\d+$/.test(s)) return GENRES[+s] || '';
  return s.split(/\0|;/)[0].trim();
}
function picMime(m, data) {
  m = String(m || '').toLowerCase();
  if (data && data[0] === 0x89 && data[1] === 0x50) return 'image/png';
  if (data && data[0] === 0xFF && data[1] === 0xD8) return 'image/jpeg';
  if (!m.includes('/')) m = 'image/' + (m === 'jpg' ? 'jpeg' : m || 'jpeg');
  return m;
}

// Byte reader over a remote file, extending the cached head when possible.
class Reader {
  constructor({ head, size, get, budget = 4e6 }) { Object.assign(this, { head, size, get, budget, spent: 0 }); }
  async bytes(s, e) {
    e = Math.min(e, this.size);
    if (s >= e) return new Uint8Array(0);
    if (e <= this.head.length) return this.head.subarray(s, e);
    const contiguous = s <= this.head.length + 65536;
    const need = contiguous ? e - this.head.length : e - s;
    if (this.spent + need > this.budget) throw new Error('read budget exceeded');
    this.spent += need;
    if (contiguous) {
      const more = await this.get(this.head.length, e - 1);
      const n = new Uint8Array(this.head.length + more.length);
      n.set(this.head); n.set(more, this.head.length);
      this.head = n;
      return n.subarray(s, Math.min(e, n.length));
    }
    return this.get(s, e - 1);
  }
}

/**
 * @param {{head:Uint8Array,size:number,get:(s:number,e:number)=>Promise<Uint8Array>,ext:string,wantPicture?:boolean,wantLyrics?:boolean}} ctx
 */
export async function readTags(ctx) {
  const r = new Reader({ ...ctx, budget: ctx.wantPicture ? 6e6 : 1.5e6 });
  const out = {};
  const u = r.head;
  try {
    if (str(u, 0, 3) === 'ID3') await id3At(r, 0, out, ctx);
    else if (str(u, 0, 4) === 'fLaC') await flac(r, 0, out, ctx);
    else if (str(u, 4, 8) === 'ftyp') await mp4(r, out, ctx);
    else if (str(u, 0, 4) === 'OggS') await ogg(r, out);
    else if (str(u, 0, 4) === 'RIFF' && str(u, 8, 12) === 'WAVE') await wav(r, out, ctx);
    else if (str(u, 0, 4) === 'FORM' && /AIF[FC]/.test(str(u, 8, 12))) await aiff(r, out, ctx);
    else if (ctx.ext === 'mp3' || ctx.ext === 'mp2') out.duration = mpegDuration(u, 0, r.size);
  } catch (e) {
    out.error = e.message;
  }
  for (const k of ['title', 'artist', 'albumArtist', 'album', 'genre']) if (out[k]) out[k] = clean(out[k]); else delete out[k];
  return out;
}

// ── ID3v2 ──────────────────────────────────────────────
function dec(enc, b) {
  let s;
  if (enc === 0) s = dl1.decode(b);
  else if (enc === 1) {
    if (b[0] === 0xFF && b[1] === 0xFE) s = d16le.decode(b.subarray(2));
    else if (b[0] === 0xFE && b[1] === 0xFF) s = d16be.decode(b.subarray(2));
    else s = d16le.decode(b);
  } else if (enc === 2) s = d16be.decode(b);
  else s = d8.decode(b);
  return s.replace(/\uFEFF/g, '').split('\0').map((x) => x.trim()).filter(Boolean).join(', ');
}
function termAt(b, p, enc) {
  if (enc === 1 || enc === 2) { for (let i = p; i + 1 < b.length; i += 2) if (b[i] === 0 && b[i + 1] === 0) return i; return b.length; }
  const i = b.indexOf(0, p); return i < 0 ? b.length : i;
}

const ID3MAP = {
  TIT2: 'title', TT2: 'title', TPE1: 'artist', TP1: 'artist', TPE2: 'albumArtist', TP2: 'albumArtist',
  TALB: 'album', TAL: 'album', TRCK: 'track', TRK: 'track', TPOS: 'disc', TPA: 'disc',
  TYER: 'year', TYE: 'year', TDRC: 'year', TDOR: 'year', TORY: 'year', TCON: 'genre', TCO: 'genre', TLEN: 'tlen',
};

async function id3At(r, base, out, ctx) {
  let u = await r.bytes(base, base + 10);
  const ver = u[3], flags = u[5];
  const tagEnd = base + synch(u, 6) + 10 + (flags & 0x10 ? 10 : 0);
  // First pass over whatever we already have; extend if fields were cut off.
  let buf = r.head.length > base ? r.head.subarray(base, Math.min(tagEnd, r.head.length)) : await r.bytes(base, Math.min(tagEnd, base + 65536));
  let res = id3Frames(buf, ver, flags, ctx);
  const missing = !res.t.title || !res.t.album;
  if (res.cut && (missing || (ctx.wantPicture && !res.pic) || (ctx.wantLyrics && !res.lyrics))) {
    const cap = ctx.wantPicture || ctx.wantLyrics ? 5e6 : 1e6;
    buf = await r.bytes(base, Math.min(tagEnd, base + cap));
    res = id3Frames(buf, ver, flags, ctx);
  }
  const t = res.t;
  Object.assign(out, {
    title: t.title, artist: t.artist, albumArtist: t.albumArtist, album: t.album,
    track: intOf(t.track), disc: intOf(t.disc), year: yearOf(t.year), genre: t.genre ? genreOf(t.genre) : '',
  });
  if (res.pic) out.pic = res.pic;
  if (res.lyrics) out.lyrics = res.lyrics;
  if (t.tlen && intOf(t.tlen) > 1000) out.duration = intOf(t.tlen) / 1000;
  // What follows the tag: FLAC stream, or MPEG audio frames.
  const after = await r.bytes(tagEnd, tagEnd + 4096);
  if (str(after, 0, 4) === 'fLaC') { const f = {}; await flac(r, tagEnd, f, ctx); if (f.duration) out.duration = f.duration; }
  else if (!out.duration && (ctx.ext === 'mp3' || ctx.ext === 'mp2' || ctx.ext === 'aac')) out.duration = mpegDuration(after, tagEnd, r.size);
}

function id3Frames(b, ver, flags, ctx) {
  const t = {};
  let pic = null, lyrics = null, cut = false;
  let p = 10;
  if (flags & 0x40 && ver >= 3) p += ver === 4 ? synch(b, 10) : u32(b, 10) + 4;
  const v2 = ver === 2, hl = v2 ? 6 : 10;
  while (p + hl <= b.length) {
    const id = str(b, p, p + (v2 ? 3 : 4));
    if (!/^[A-Z0-9]{3,4}$/.test(id)) break;
    const size = v2 ? u24(b, p + 3) : ver === 4 ? synch(b, p + 4) : u32(b, p + 4);
    const fflags = v2 ? 0 : b[p + 9];
    p += hl;
    if (size <= 0) continue;
    if (p + size > b.length) { cut = true; break; }
    let f = b.subarray(p, p + size);
    p += size;
    if (ver === 4 && fflags & 0x01) f = f.subarray(4); // data length indicator
    if (ver === 4 && fflags & 0x0C) continue; // compressed/encrypted
    const key = ID3MAP[id];
    if (key) { if (!t[key]) t[key] = dec(f[0], f.subarray(1)); }
    else if (id === 'TXXX') {
      const enc = f[0], e = termAt(f, 1, enc);
      const desc = dec(enc, f.subarray(1, e)).toUpperCase();
      const val = dec(enc, f.subarray(e + (enc === 1 || enc === 2 ? 2 : 1)));
      if ((desc === 'ALBUM ARTIST' || desc === 'ALBUMARTIST') && !t.albumArtist) t.albumArtist = val;
    } else if ((id === 'APIC' || id === 'PIC') && (!pic || pic.type !== 3)) {
      const enc = f[0];
      let q = 1, mime;
      if (v2) { mime = str(f, 1, 4); q = 4; } else { const e = f.indexOf(0, 1); mime = str(f, 1, e); q = e + 1; }
      const ptype = f[q++];
      q = termAt(f, q, enc) + (enc === 1 || enc === 2 ? 2 : 1);
      const data = f.subarray(q);
      if (data.length > 64) pic = { type: ptype, mime: picMime(mime, data), data };
    } else if ((id === 'USLT' || id === 'ULT') && ctx.wantLyrics && !lyrics) {
      const enc = f[0];
      const e = termAt(f, 4, enc);
      const raw = f.subarray(e + (enc === 1 || enc === 2 ? 2 : 1));
      lyrics = (enc === 0 ? dl1.decode(raw) : enc === 3 ? d8.decode(raw) : enc === 2 ? d16be.decode(raw) :
        (raw[0] === 0xFE ? d16be.decode(raw.subarray(2)) : d16le.decode(raw[0] === 0xFF ? raw.subarray(2) : raw))).replace(/\0/g, '').trim();
    }
  }
  return { t, pic, lyrics, cut };
}

// ── MPEG audio duration (Xing/Info/VBRI or CBR estimate) ──
const BR = [
  [[0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448], [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384], [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320]],
  [[0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256], [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160], [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160]],
];
const SR = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };

export function mpegDuration(u, absOffset, fileSize) {
  for (let i = 0; i + 4 < u.length; i++) {
    if (u[i] !== 0xFF || (u[i + 1] & 0xE0) !== 0xE0) continue;
    const b1 = u[i + 1], b2 = u[i + 2], b3 = u[i + 3];
    const ver = (b1 >> 3) & 3, layerBits = (b1 >> 1) & 3, bri = b2 >> 4, sri = (b2 >> 2) & 3;
    if (ver === 1 || layerBits === 0 || bri === 0 || bri === 15 || sri === 3) continue;
    const v1 = ver === 3, L = 4 - layerBits; // 1,2,3
    const sr = SR[ver][sri];
    const br = BR[v1 ? 0 : 1][L - 1][bri] * 1000;
    const spf = L === 1 ? 384 : L === 3 && !v1 ? 576 : 1152;
    const mono = (b3 >> 6) === 3;
    // sanity: next frame header should follow
    const flen = L === 1 ? (((12 * br) / sr) + ((b2 >> 1) & 1)) * 4 : Math.floor(((L === 3 && !v1 ? 72 : 144) * br) / sr) + ((b2 >> 1) & 1);
    const nx = i + flen;
    if (nx + 1 < u.length && !(u[nx] === 0xFF && (u[nx + 1] & 0xE0) === 0xE0)) continue;
    const xo = i + 4 + (v1 ? (mono ? 17 : 32) : (mono ? 9 : 17));
    const tag = str(u, xo, xo + 4);
    if ((tag === 'Xing' || tag === 'Info') && u32(u, xo + 4) & 1) {
      const frames = u32(u, xo + 8);
      if (frames) return (frames * spf) / sr;
    }
    const vo = i + 36;
    if (str(u, vo, vo + 4) === 'VBRI') { const frames = u32(u, vo + 14); if (frames) return (frames * spf) / sr; }
    return Math.max(0, ((fileSize - (absOffset + i)) * 8) / br);
  }
  return 0;
}

// ── FLAC ───────────────────────────────────────────────
async function flac(r, base, out, ctx) {
  let p = base + 4;
  for (let guard = 0; guard < 128 && p + 4 <= r.size; guard++) {
    const h = await r.bytes(p, p + 4);
    const last = h[0] & 0x80, type = h[0] & 0x7F, len = u24(h, 1);
    const ds = p + 4, de = ds + len;
    if (type === 0) {
      const d = await r.bytes(ds, de);
      const sr = (d[10] << 12) | (d[11] << 4) | (d[12] >> 4);
      const total = (d[13] & 0x0F) * 2 ** 32 + u32(d, 14);
      if (sr && total) out.duration = total / sr;
    } else if (type === 4) {
      if (len < 2e6) vorbisComments(await r.bytes(ds, de), 0, out, ctx);
    } else if (type === 6 && (!out.pic || out.pic.type !== 3) && (ctx.wantPicture || de <= r.head.length)) {
      if (len < 8e6) { const pic = flacPicture(await r.bytes(ds, de)); if (pic) out.pic = pic; }
    }
    p = de;
    if (last) break;
  }
}
function flacPicture(d, off = 0) {
  let p = off;
  const type = u32(d, p); p += 4;
  const ml = u32(d, p); p += 4;
  const mime = str(d, p, p + ml); p += ml;
  const dl = u32(d, p); p += 4 + dl;
  p += 16;
  const len = u32(d, p); p += 4;
  const data = d.subarray(p, p + len);
  return data.length > 64 ? { type, mime: picMime(mime, data), data } : null;
}
function vorbisComments(d, p, out, ctx) {
  const vl = u32le(d, p); p += 4 + vl;
  const n = u32le(d, p); p += 4;
  for (let i = 0; i < n && p + 4 <= d.length; i++) {
    const len = u32le(d, p); p += 4;
    if (p + len > d.length) break;
    const s = d8.decode(d.subarray(p, p + len)); p += len;
    const eq = s.indexOf('=');
    if (eq < 0) continue;
    const k = s.slice(0, eq).toUpperCase(), v = s.slice(eq + 1);
    const set = (key, val) => { if (!out[key]) out[key] = val; };
    switch (k) {
      case 'TITLE': set('title', v); break;
      case 'ARTIST': out.artist = out.artist ? out.artist + ', ' + v : v; break;
      case 'ALBUMARTIST': case 'ALBUM ARTIST': case 'ALBUM_ARTIST': set('albumArtist', v); break;
      case 'ALBUM': set('album', v); break;
      case 'TRACKNUMBER': set('track', intOf(v)); break;
      case 'DISCNUMBER': set('disc', intOf(v)); break;
      case 'DATE': case 'YEAR': case 'ORIGINALDATE': set('year', yearOf(v)); break;
      case 'GENRE': set('genre', genreOf(v)); break;
      case 'LYRICS': case 'UNSYNCEDLYRICS': if (ctx.wantLyrics) set('lyrics', v); break;
      case 'METADATA_BLOCK_PICTURE':
        if (!out.pic || out.pic.type !== 3) {
          try { const bin = Uint8Array.from(atob(v), (c) => c.charCodeAt(0)); const pic = flacPicture(bin); if (pic) out.pic = pic; } catch {}
        }
        break;
    }
  }
}

// ── MP4 / M4A ──────────────────────────────────────────
async function mp4(r, out, ctx) {
  let p = 0, moov = null;
  for (let guard = 0; guard < 64 && p + 8 <= r.size; guard++) {
    const h = await r.bytes(p, p + 16);
    let size = u32(h, 0), hl = 8;
    const type = str(h, 4, 8);
    if (size === 1) { size = u32(h, 8) * 2 ** 32 + u32(h, 12); hl = 16; } else if (size === 0) size = r.size - p;
    if (size < 8) break;
    if (type === 'moov') { if (size - hl > 8e6) break; moov = await r.bytes(p + hl, p + size); break; }
    p += size;
  }
  if (!moov) return;
  walkMp4(moov, 0, moov.length, out, ctx, 0);
}
const MP4MAP = { '\xa9nam': 'title', '\xa9ART': 'artist', aART: 'albumArtist', '\xa9alb': 'album', '\xa9day': 'year', '\xa9gen': 'genre', '\xa9lyr': 'lyrics' };
function walkMp4(u, s, e, out, ctx, depth) {
  let p = s;
  while (p + 8 <= e && depth < 8) {
    let size = u32(u, p);
    const type = str(u, p + 4, p + 8);
    if (size === 0) size = e - p;
    if (size < 8 || p + size > e) break;
    const cs = p + 8, ce = p + size;
    if (type === 'mvhd') {
      const v = u[cs];
      const ts = v === 1 ? u32(u, cs + 20) : u32(u, cs + 12);
      const dur = v === 1 ? u32(u, cs + 24) * 2 ** 32 + u32(u, cs + 28) : u32(u, cs + 16);
      if (ts) out.duration = dur / ts;
    } else if (type === 'udta' || type === 'ilst') walkMp4(u, cs, ce, out, ctx, depth + 1);
    else if (type === 'meta') walkMp4(u, str(u, cs + 4, cs + 8) === 'hdlr' ? cs : cs + 4, ce, out, ctx, depth + 1);
    else if (depth >= 2) {
      // ilst item: contains a 'data' box
      const dp = cs;
      if (str(u, dp + 4, dp + 8) === 'data') {
        const dsz = u32(u, dp), dtype = u32(u, dp + 8) & 0xFFFFFF;
        const val = u.subarray(dp + 16, Math.min(dp + dsz, ce));
        if (MP4MAP[type]) {
          const k = MP4MAP[type];
          if (k === 'lyrics' && !ctx.wantLyrics) { /* skip */ } else {
            const sv = d8.decode(val);
            if (!out[k]) out[k] = k === 'year' ? yearOf(sv) : k === 'genre' ? genreOf(sv) : sv;
          }
        } else if (type === 'trkn' && val.length >= 4) out.track = (val[2] << 8) | val[3];
        else if (type === 'disk' && val.length >= 4) out.disc = (val[2] << 8) | val[3];
        else if (type === 'gnre' && val.length >= 2 && !out.genre) out.genre = GENRES[((val[0] << 8) | val[1]) - 1] || '';
        else if (type === 'covr' && !out.pic && val.length > 64) out.pic = { type: 3, mime: picMime(dtype === 14 ? 'image/png' : 'image/jpeg', val), data: val };
      }
    }
    p += size;
  }
}

// ── Ogg Vorbis / Opus ──────────────────────────────────
async function ogg(r, out) {
  const h = await r.bytes(0, Math.min(r.size, 512 * 1024));
  // Reassemble the first packets across pages.
  const packets = [];
  let cur = [], p = 0;
  while (p + 27 <= h.length && packets.length < 2) {
    if (str(h, p, p + 4) !== 'OggS') break;
    const n = h[p + 26];
    let dp = p + 27 + n;
    for (let i = 0; i < n; i++) {
      const len = h[p + 27 + i];
      cur.push(h.subarray(dp, Math.min(dp + len, h.length)));
      dp += len;
      if (len < 255) { packets.push(concat(cur)); cur = []; if (packets.length >= 2) break; }
    }
    p = dp;
  }
  if (cur.length && packets.length < 2) packets.push(concat(cur)); // truncated comment packet
  let rate = 0, preSkip = 0;
  const id = packets[0];
  if (id && str(id, 0, 8) === 'OpusHead') { rate = 48000; preSkip = id[10] | (id[11] << 8); }
  else if (id && str(id, 1, 7) === 'vorbis') rate = u32le(id, 12);
  const c = packets[1];
  if (c) {
    if (str(c, 0, 8) === 'OpusTags') vorbisComments(c, 8, out, {});
    else if (str(c, 1, 7) === 'vorbis') vorbisComments(c, 7, out, {});
  }
  if (rate && r.size > 0) {
    const start = Math.max(0, r.size - 65536);
    const tail = await r.bytes(start, r.size);
    let last = -1, i = 0;
    while ((i = indexOf(tail, 'OggS', i)) >= 0) { last = i; i += 4; }
    if (last >= 0 && last + 14 <= tail.length) {
      const g = u64le(tail, last + 6);
      if (g > 0 && g < 2 ** 50) out.duration = (g - preSkip) / rate;
    }
  }
}
function concat(parts) {
  const n = parts.reduce((a, b) => a + b.length, 0);
  const o = new Uint8Array(n); let k = 0;
  for (const x of parts) { o.set(x, k); k += x.length; }
  return o;
}

// ── WAV / AIFF ─────────────────────────────────────────
async function wav(r, out, ctx) {
  let p = 12, byteRate = 0;
  for (let guard = 0; guard < 64 && p + 8 <= r.size; guard++) {
    const h = await r.bytes(p, p + 8);
    const id = str(h, 0, 4), len = u32le(h, 4);
    const ds = p + 8;
    if (id === 'fmt ') byteRate = u32le(await r.bytes(ds, ds + 16), 8);
    else if (id === 'data') { if (byteRate) out.duration = len / byteRate; }
    else if (id === 'LIST' && len < 1e6) {
      const d = await r.bytes(ds, ds + len);
      if (str(d, 0, 4) === 'INFO') {
        let q = 4;
        const M = { INAM: 'title', IART: 'artist', IPRD: 'album', ICRD: 'year', IGNR: 'genre', ITRK: 'track', IPRT: 'track' };
        while (q + 8 <= d.length) {
          const k = str(d, q, q + 4), l = u32le(d, q + 4);
          const v = clean(dl1.decode(d.subarray(q + 8, q + 8 + l)));
          if (M[k] && !out[M[k]]) out[M[k]] = M[k] === 'year' ? yearOf(v) : M[k] === 'track' ? intOf(v) : v;
          q += 8 + l + (l & 1);
        }
      }
    } else if ((id === 'id3 ' || id === 'ID3 ') && len < 8e6) {
      const t = {}; await id3At(r, ds, t, { ...ctx, ext: 'wav' });
      for (const [k, v] of Object.entries(t)) if (v && k !== 'duration') out[k] = v;
    }
    p = ds + len + (len & 1);
  }
}
async function aiff(r, out, ctx) {
  let p = 12;
  for (let guard = 0; guard < 64 && p + 8 <= r.size; guard++) {
    const h = await r.bytes(p, p + 8);
    const id = str(h, 0, 4), len = u32(h, 4), ds = p + 8;
    if (id === 'COMM') {
      const d = await r.bytes(ds, ds + 18);
      const frames = u32(d, 2);
      // 80-bit extended sample rate
      const exp = ((d[8] & 0x7F) << 8) | d[9];
      const mant = u32(d, 10);
      const rate = mant * 2 ** (exp - 16383 - 31);
      if (rate) out.duration = frames / rate;
    } else if ((id === 'ID3 ' || id === 'id3 ') && len < 8e6) {
      const t = {}; await id3At(r, ds, t, { ...ctx, ext: 'aiff' });
      for (const [k, v] of Object.entries(t)) if (v && k !== 'duration') out[k] = v;
    }
    p = ds + len + (len & 1);
  }
}
