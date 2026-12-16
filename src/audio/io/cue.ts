/**
 * CUE sheets: one audio file (an album "image") described as several tracks.
 *
 * Times are in CUE frames (1/75 s), which convert to samples exactly at every common rate
 * (44.1/48/88.2/96/176.4/192 kHz are all multiples of 75), so consecutive tracks of one file
 * join sample-exactly: each track plays from its INDEX 01 up to the next track's INDEX 01
 * (pre-gaps stay with the previous track, as on the disc).
 */

export interface CueTrack {
  number: number;
  title?: string;
  performer?: string;
  /** INDEX 01, CUE frames from the start of the file. */
  start: number;
  /** Next track's INDEX 01 in the same file; null = to the end of the file. */
  end: number | null;
}

export interface CueFile {
  /** File name as written in the sheet. */
  name: string;
  tracks: CueTrack[];
}

export interface CueSheet {
  title?: string;
  performer?: string;
  files: CueFile[];
}

/** A CUE track as the engine plays it: a region of a file plus the track's own tags. */
export interface CueRegion {
  track: number;
  start: number;
  end: number | null;
  title?: string;
  performer?: string;
  album?: string;
}

/** Decode a .cue file: UTF-8 when valid (BOM or not), otherwise Windows-1252 (common for older rips). */
export function decodeCueText(bytes: ArrayBuffer): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/^\uFEFF/, '');
  } catch {
    return new TextDecoder('windows-1252').decode(bytes);
  }
}

/** "mm:ss:ff" → CUE frames. */
function cueTime(s: string): number | null {
  const m = /^(\d+):(\d{1,2}):(\d{1,2})$/.exec(s.trim());
  if (!m) return null;
  return (Number(m[1]) * 60 + Number(m[2])) * 75 + Number(m[3]);
}

/** A command's argument: quoted string or the rest of the line. */
function arg(rest: string): string {
  const t = rest.trim();
  const q = /^"((?:[^"\\]|\\.)*)"/.exec(t);
  if (q) return q[1];
  return t;
}

export function parseCue(text: string): CueSheet {
  const sheet: CueSheet = { files: [] };
  let file: CueFile | null = null;
  let track: CueTrack | null = null;
  for (const raw of text.split(/\r\n|\r|\n/)) {
    const line = raw.trim();
    const sp = line.indexOf(' ');
    const cmd = (sp < 0 ? line : line.slice(0, sp)).toUpperCase();
    const rest = sp < 0 ? '' : line.slice(sp + 1);
    if (cmd === 'FILE') {
      // FILE "name" TYPE — drop the trailing type word
      const t = rest.trim();
      const name = t.startsWith('"') ? arg(t) : t.replace(/\s+\S+$/, '');
      file = { name, tracks: [] };
      sheet.files.push(file);
      track = null;
    } else if (cmd === 'TRACK' && file) {
      const n = parseInt(rest, 10);
      track = { number: Number.isFinite(n) ? n : file.tracks.length + 1, start: -1, end: null };
      if (/\bAUDIO\b/i.test(rest)) file.tracks.push(track);
      else track = null; // data tracks are not audio
    } else if (cmd === 'TITLE') {
      if (track) track.title = arg(rest);
      else if (!file || file.tracks.length === 0) sheet.title ??= arg(rest);
    } else if (cmd === 'PERFORMER') {
      if (track) track.performer = arg(rest);
      else if (!file || file.tracks.length === 0) sheet.performer ??= arg(rest);
    } else if (cmd === 'INDEX' && track) {
      const [num, time] = rest.trim().split(/\s+/);
      const t = cueTime(time ?? '');
      if (t === null) continue;
      if (Number(num) === 1) track.start = t; // INDEX 00 (pre-gap) belongs to the previous track
    }
  }
  for (const f of sheet.files) {
    f.tracks = f.tracks.filter((t) => t.start >= 0).sort((a, b) => a.start - b.start);
    f.tracks.forEach((t, i) => {
      t.end = i + 1 < f.tracks.length ? f.tracks[i + 1].start : null;
    });
  }
  sheet.files = sheet.files.filter((f) => f.tracks.length > 0);
  return sheet;
}

/** The regions a sheet describes for one of its files. */
export function regionsOf(sheet: CueSheet, file: CueFile): CueRegion[] {
  return file.tracks.map((t) => ({
    track: t.number,
    start: t.start,
    end: t.end,
    title: t.title,
    performer: t.performer ?? sheet.performer,
    album: sheet.title,
  }));
}

/** Base name without extension, lower-cased (CUE sheets often name a .wav that was later converted to .flac). */
export function stem(name: string): string {
  const base = name.replace(/^.*[\\/]/, '');
  const dot = base.lastIndexOf('.');
  return (dot > 0 ? base.slice(0, dot) : base).toLowerCase();
}

/** Tags of a CUE track over the file's own. */
export function withCueTags<T extends { title?: string; artist?: string; album?: string }>(meta: T, region: CueRegion | undefined): T {
  if (!region) return meta;
  return {
    ...meta,
    title: region.title ?? meta.title,
    artist: region.performer ?? meta.artist,
    album: region.album ?? meta.album,
  };
}

/** Region length in seconds, when its end is known. */
export function regionSeconds(region: CueRegion, fileSeconds?: number): number | undefined {
  const end = region.end ?? (fileSeconds !== undefined ? fileSeconds * 75 : null);
  return end === null ? undefined : Math.max(0, (end - region.start) / 75);
}
