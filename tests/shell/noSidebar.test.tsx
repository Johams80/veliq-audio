// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { App } from '../../src/App';
import { APP_CONFIG } from '../../src/config/app.config';
import { useUiStore } from '../../src/state/ui.store';

/** Render and flush the async effects App starts on mount (device enumeration, capability probe). */
async function renderApp() {
  let r!: ReturnType<typeof render>;
  await act(async () => {
    r = render(<App />);
  });
  return r;
}

const VIEWPORTS = [
  { name: 'desktop', width: 1440, height: 900 },
  { name: 'laptop', width: 1280, height: 800 },
  { name: 'tablet', width: 768, height: 1024 },
  { name: 'mobile', width: 390, height: 844 },
];

function setViewport(width: number, height: number) {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
  Object.defineProperty(window, 'innerHeight', { configurable: true, value: height });
  Object.defineProperty(window.screen, 'availWidth', { configurable: true, value: width });
  Object.defineProperty(window.screen, 'availHeight', { configurable: true, value: height });
  window.dispatchEvent(new Event('resize'));
}

function assertNoSidebars(container: HTMLElement) {
  expect(container.querySelectorAll('aside').length).toBe(0);
  expect(container.querySelectorAll('[role="complementary"]').length).toBe(0);
  expect(container.querySelectorAll('[class*="sidebar" i], [class*="drawer" i], [data-drawer]').length).toBe(0);
  // No modal/off-canvas navigation either.
  expect(container.querySelectorAll('dialog, [role="dialog"]').length).toBe(0);
}

beforeEach(() => {
  useUiStore.setState({ activeTab: 'listen', screenMode: 'default' });
});
afterEach(() => cleanup());

describe('shell: tabs only, zero sidebars/drawers', () => {
  for (const vp of VIEWPORTS) {
    it(`${vp.name} ${vp.width}×${vp.height}: four top tabs, sub-tabs, no sidebar on every tab`, async () => {
      setViewport(vp.width, vp.height);
      const { container } = await renderApp();
      const main = screen.getByRole('tablist', { name: 'Main sections' });
      const tabs = within(main).getAllByRole('tab');
      expect(tabs.map((t) => t.textContent)).toEqual(APP_CONFIG.tabs.map((t) => t.label));
      for (const t of APP_CONFIG.tabs) {
        await act(async () => fireEvent.click(within(main).getByRole('tab', { name: t.label })));
        expect(within(main).getByRole('tab', { name: t.label }).getAttribute('aria-selected')).toBe('true');
        const subs: readonly { id: string; label: string }[] = APP_CONFIG.subTabs[t.id];
        if (subs.length === 0) {
          // Single-page section: no sub-tab strip at all.
          expect(screen.queryByRole('tablist', { name: `${t.label} views` })).toBeNull();
          assertNoSidebars(container);
          continue;
        }
        const sub = screen.getByRole('tablist', { name: `${t.label} views` });
        expect(within(sub).getAllByRole('tab').length).toBe(subs.length);
        // Visit every sub-tab (labels may carry a count, e.g. "Tracks · 3").
        for (const st of subs) {
          await act(async () => fireEvent.click(within(sub).getByRole('tab', { name: new RegExp(`^${st.label}`) })));
          assertNoSidebars(container);
        }
      }
    });
  }

  it('navigates Analyze graphs by keyboard and remembers the selected graph per section', async () => {
    await renderApp();
    const main = screen.getByRole('tablist', { name: 'Main sections' });
    fireEvent.click(within(main).getByRole('tab', { name: 'Analyze' }));
    const analyze = screen.getByRole('tablist', { name: 'Analyze views' });
    fireEvent.click(within(analyze).getByRole('tab', { name: 'Spectrogram' }));
    const spectrogram = within(screen.getByRole('tabpanel', { name: 'Spectrogram' }));
    expect(spectrogram.queryByRole('tablist')).toBeNull();
    const liveSpectrogram = spectrogram.getByRole('heading', { name: 'Live spectrogram' });
    const waveform = spectrogram.getByRole('heading', { name: 'Source waveform' });
    expect(liveSpectrogram.compareDocumentPosition(waveform) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    fireEvent.click(within(analyze).getByRole('tab', { name: 'Spectrum' }));

    const graphs = within(screen.getByRole('tablist', { name: 'Spectrum graphs' }));
    expect(graphs.getAllByRole('tab').map((tab) => tab.textContent)).toEqual([
      'Live FFT', 'Octave Bands', 'Vectorscope', 'Oscilloscope', 'Phase History',
    ]);
    const live = graphs.getByRole('tab', { name: 'Live FFT', selected: true });
    fireEvent.keyDown(live, { key: 'ArrowRight' });
    const octaves = graphs.getByRole('tab', { name: 'Octave Bands', selected: true });
    expect(document.activeElement).toBe(octaves);
    const panel = screen.getByRole('tabpanel', { name: 'Octave Bands' });
    expect(octaves.getAttribute('aria-controls')).toBe(panel.id);
    expect(screen.queryByRole('img', { name: /live FFT spectrum/i })).toBeNull();

    fireEvent.click(within(analyze).getByRole('tab', { name: 'Signal Path' }));
    expect(screen.queryByRole('tablist', { name: /graphs/ })).toBeNull();
    fireEvent.click(within(analyze).getByRole('tab', { name: 'Spectrum' }));
    expect(screen.getByRole('tabpanel', { name: 'Octave Bands' })).toBeTruthy();
  });

  it('arrow keys move between top-level tabs', async () => {
    await renderApp();
    const main = screen.getByRole('tablist', { name: 'Main sections' });
    const first = within(main).getAllByRole('tab')[0];
    act(() => fireEvent.keyDown(first, { key: 'ArrowRight' }));
    expect(useUiStore.getState().activeTab).toBe('sound');
  });
});

describe('shell: two-mode screen lock', () => {
  it('starts in default mode with a locked stage that does not resize with the window', async () => {
    setViewport(1920, 1080);
    await renderApp();
    const stage = screen.getByTestId('stage');
    expect(stage.dataset.screenMode).toBe('default');
    const w = stage.style.width;
    const h = stage.style.height;
    act(() => {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1000 });
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: 700 });
      window.dispatchEvent(new Event('resize'));
    });
    expect(stage.style.width).toBe(w);
    expect(stage.style.height).toBe(h);
    expect(stage.style.transform).toMatch(/scale\(/);
  });

  it('screen mode store only ever holds default or fullscreen', async () => {
    await renderApp();
    act(() => useUiStore.getState().setScreenMode('fullscreen'));
    expect(screen.getByTestId('stage').dataset.screenMode).toBe('fullscreen');
    expect(() => useUiStore.getState().setScreenMode('windowed' as never)).toThrow();
    expect(useUiStore.getState().screenMode).toBe('fullscreen');
  });
});

describe('Diagnostics renders truthful capability badges', () => {
  it('shows exclusive output as unsupported and never a WASM badge', async () => {
    await renderApp();
    await act(async () => useUiStore.getState().setTab('settings'));
    await act(async () => useUiStore.getState().setSubTab('settings', 'system'));
    // System opens on Health; the capability list is its own view.
    await act(async () => fireEvent.click(screen.getByRole('tab', { name: 'Capabilities' })));
    const row = document.querySelector('[data-cap="output.exclusive"] [data-status]');
    expect(row?.getAttribute('data-status')).toBe('UNSUPPORTED_ON_PLATFORM');
    expect(document.querySelectorAll('[data-status="REALTIME_WASM"]').length).toBe(0);
  });
});
