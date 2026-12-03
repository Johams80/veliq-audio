export type Shell = 'web' | 'tauri-desktop' | 'tauri-mobile';
export type Os = 'macos' | 'windows' | 'linux' | 'ios' | 'android' | 'unknown';
export type Engine = 'chromium' | 'webkit' | 'gecko' | 'unknown';

export interface PlatformInfo {
  shell: Shell;
  os: Os;
  engine: Engine;
  coarsePointer: boolean;
}

/** Narrow, injectable view of the runtime so detection is unit-testable. */
export interface RuntimeProbe {
  userAgent: string;
  platformHint?: string;
  maxTouchPoints: number;
  hasTauri: boolean;
  coarsePointer: boolean;
}

export function probeRuntime(): RuntimeProbe {
  const nav = typeof navigator !== 'undefined' ? navigator : undefined;
  const uaData = (nav as Navigator & { userAgentData?: { platform?: string } } | undefined)?.userAgentData;
  return {
    userAgent: nav?.userAgent ?? '',
    platformHint: uaData?.platform,
    maxTouchPoints: nav?.maxTouchPoints ?? 0,
    hasTauri: typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window,
    coarsePointer: typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches,
  };
}

export function detectPlatform(p: RuntimeProbe = probeRuntime()): PlatformInfo {
  const ua = p.userAgent;
  let os: Os = 'unknown';
  if (/android/i.test(ua)) os = 'android';
  else if (/iphone|ipad|ipod/i.test(ua) || (/macintosh/i.test(ua) && p.maxTouchPoints > 1)) os = 'ios';
  else if (/mac os x|macintosh/i.test(ua) || p.platformHint === 'macOS') os = 'macos';
  else if (/windows/i.test(ua) || p.platformHint === 'Windows') os = 'windows';
  else if (/linux|cros/i.test(ua)) os = 'linux';

  let engine: Engine = 'unknown';
  if (/firefox|fxios/i.test(ua)) engine = 'gecko';
  else if (/chrome|chromium|crios|edg\//i.test(ua) && !/iphone|ipad/i.test(ua)) engine = 'chromium';
  else if (/applewebkit/i.test(ua)) engine = 'webkit';

  const mobile = os === 'ios' || os === 'android';
  const shell: Shell = p.hasTauri ? (mobile ? 'tauri-mobile' : 'tauri-desktop') : 'web';
  return { shell, os, engine, coarsePointer: p.coarsePointer };
}
