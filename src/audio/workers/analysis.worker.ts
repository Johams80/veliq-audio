/**
 * Offline analysis worker: BS.1770 loudness, LRA, true peak and the waveform
 * overview — computed off the main thread on the decoded PCM.
 */
import { analyzeLoudness, quickScan, type LoudnessReport, type QuickScan } from '../dsp/loudness';
import { computeWaveformPeaks, type WaveformPeaks } from '../dsp/waveformPeaks';

export interface AnalysisRequest {
  id: number;
  channels: Float32Array[];
  sampleRate: number;
  buckets: number;
}

/** Two replies per request: a fast scan first (gates playback), then the full analysis. */
export type AnalysisResponse =
  | { id: number; kind: 'quick'; scan: QuickScan }
  | { id: number; kind: 'full'; loudness: LoudnessReport; peaks: WaveformPeaks };

interface WorkerScope {
  onmessage: ((e: MessageEvent<AnalysisRequest>) => void) | null;
  postMessage(msg: AnalysisResponse, transfer?: Transferable[]): void;
}

const scope = self as unknown as WorkerScope;

scope.onmessage = (e) => {
  const { id, channels, sampleRate, buckets } = e.data;
  const scan = quickScan(channels, sampleRate);
  scope.postMessage({ id, kind: 'quick', scan });
  const loudness = analyzeLoudness(channels, sampleRate, scan.truePeakDbtp);
  const peaks = computeWaveformPeaks(channels, buckets);
  scope.postMessage({ id, kind: 'full', loudness, peaks }, peaks.channels.map((c) => c.buffer as ArrayBuffer));
};
