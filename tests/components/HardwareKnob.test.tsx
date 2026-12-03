// @vitest-environment jsdom
import { act, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it } from 'vitest';
import { HardwareKnob } from '../../src/components/hardware/HardwareKnob';
import { DRAG_PIXELS_FULL_RANGE } from '../../src/components/hardware/knobMath';

function Harness({ initial = -30, onValue }: { initial?: number; onValue?: (v: number) => void }) {
  const [v, setV] = useState(initial);
  return (
    <HardwareKnob
      label="Master"
      value={v}
      min={-60}
      max={0}
      defaultValue={-6}
      step={0.5}
      onChange={(x) => {
        setV(x);
        onValue?.(x);
      }}
      unit="dB"
    />
  );
}

const slider = () => screen.getByRole('slider', { name: 'Master' });
const now = () => Number(slider().getAttribute('aria-valuenow'));

describe('<HardwareKnob />', () => {
  it('exposes role="slider" with full ARIA value state', () => {
    render(<Harness />);
    const s = slider();
    expect(s.getAttribute('aria-valuemin')).toBe('-60');
    expect(s.getAttribute('aria-valuemax')).toBe('0');
    expect(now()).toBe(-30);
    expect(s.getAttribute('aria-valuetext')).toBe('-30.0 dB');
    expect(s.tabIndex).toBe(0);
    expect((s as HTMLElement).style.touchAction).toBe('none');
  });

  it('keyboard: arrows step, PageUp/Down ×10, Home/End limits, Enter resets', () => {
    render(<Harness />);
    const s = slider();
    fireEvent.keyDown(s, { key: 'ArrowUp' });
    expect(now()).toBeCloseTo(-29.5);
    fireEvent.keyDown(s, { key: 'PageDown' });
    expect(now()).toBeCloseTo(-34.5);
    fireEvent.keyDown(s, { key: 'End' });
    expect(now()).toBe(0);
    fireEvent.keyDown(s, { key: 'Home' });
    expect(now()).toBe(-60);
    fireEvent.keyDown(s, { key: 'Enter' });
    expect(now()).toBe(-6);
  });

  it('double-click resets to the default (detent) value', () => {
    render(<Harness />);
    fireEvent.doubleClick(slider());
    expect(now()).toBe(-6);
  });

  it('mouse wheel steps up / down', () => {
    render(<Harness />);
    fireEvent.wheel(slider(), { deltaY: -100 });
    expect(now()).toBeCloseTo(-29.5);
    fireEvent.wheel(slider(), { deltaY: 100 });
    fireEvent.wheel(slider(), { deltaY: 100 });
    expect(now()).toBeCloseTo(-30.5);
  });

  it('vertical drag with pointer capture; Shift-drag is 10× finer', () => {
    render(<Harness />);
    const s = slider();
    // jsdom PointerEvent lacks pointerId/clientY wiring in some versions: use MouseEvent-compatible init.
    act(() => {
      fireEvent.pointerDown(s, { button: 0, pointerId: 1, clientY: 300, pointerType: 'mouse' });
      fireEvent.pointerMove(s, { pointerId: 1, clientY: 300 - DRAG_PIXELS_FULL_RANGE / 2 });
    });
    expect(now()).toBeCloseTo(0, 5); // half a sweep up from −30 → 0
    act(() => {
      fireEvent.pointerMove(s, { pointerId: 1, clientY: 300 - DRAG_PIXELS_FULL_RANGE / 2 + 100, shiftKey: true });
      fireEvent.pointerUp(s, { pointerId: 1 });
    });
    // 100 px down with Shift = 1/20 of the range = 3 dB.
    expect(now()).toBeCloseTo(-3, 5);
  });
});
