import { describe, expect, it } from 'vitest';
import { decideRoute } from '../../src/audio/routing/autoSwitch';
import { classifyByLabel } from '../../src/audio/routing/classify';
import type { OutputDevice } from '../../src/audio/routing/deviceManager';

const dev = (deviceId: string, label: string, isDefault = false): OutputDevice => ({ deviceId, label, isDefault, classification: classifyByLabel(label) });

describe('route classification (label heuristic)', () => {
  it.each([
    ['LG TV (HDMI)', 'hdmi'],
    ['Default - DELL U2720Q (DisplayPort)', 'hdmi'],
    ['AirPods Pro', 'bluetooth'],
    ['Sony WH-1000XM5 (Bluetooth)', 'bluetooth'],
    ['External Headphones', 'headphone'],
    ['Headphones (Realtek(R) Audio)', 'headphone'],
    ['MacBook Pro Speakers', null],
  ])('%s → %s', (label, profile) => {
    const c = classifyByLabel(label);
    expect(c.profile).toBe(profile);
    expect(c.detectedBy).toBe('device-label-heuristic');
  });

  it('empty labels (no permission) classify as unknown with no claim', () => {
    expect(classifyByLabel('')).toEqual({ profile: null, detectedBy: 'none' });
  });
});

describe('auto-switch decision', () => {
  const devices = [dev('default', 'Default - AirPods Pro', true), dev('hdmi1', 'Samsung TV (HDMI)'), dev('spk', 'MacBook Pro Speakers')];

  it('follows the default device and applies the Bluetooth profile ceiling', () => {
    const d = decideRoute(devices, 'default', false);
    expect(d.profile).toBe('bluetooth');
    expect(d.limiterCeilingDbtp).toBe(-1);
    expect(d.reason).toMatch(/heuristic/);
  });

  it('HDMI Exclusive profile states plainly that exclusive mode is unavailable in the browser', () => {
    const d = decideRoute(devices, 'hdmi1', false);
    expect(d.profile).toBe('hdmi');
    expect(d.exclusiveUnavailable).toBe(true);
    expect(d.reason).toMatch(/shared OS mixer/);
  });

  it('falls back to the default when the selected device disappears', () => {
    expect(decideRoute(devices, 'gone', false).device?.deviceId).toBe('default');
  });

  it('no devices → no profile', () => {
    expect(decideRoute([], 'default', false).profile).toBeNull();
  });
});
