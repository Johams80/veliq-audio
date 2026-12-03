/** Min/max overview of a channel in `buckets` columns for waveform drawing. */
export interface WaveformPeaks {
  buckets: number;
  /** Interleaved [min0, max0, min1, max1, …] per channel. */
  channels: Float32Array[];
}

export function computeWaveformPeaks(channels: Float32Array[], buckets: number): WaveformPeaks {
  const out = channels.map((ch) => {
    const peaks = new Float32Array(buckets * 2);
    const per = ch.length / buckets;
    for (let b = 0; b < buckets; b++) {
      const s = Math.floor(b * per);
      const e = Math.max(s + 1, Math.floor((b + 1) * per));
      let lo = Infinity;
      let hi = -Infinity;
      for (let i = s; i < e && i < ch.length; i++) {
        const v = ch[i];
        if (v < lo) lo = v;
        if (v > hi) hi = v;
      }
      peaks[2 * b] = lo === Infinity ? 0 : lo;
      peaks[2 * b + 1] = hi === -Infinity ? 0 : hi;
    }
    return peaks;
  });
  return { buckets, channels: out };
}
