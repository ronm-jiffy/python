/**
 * Lightweight zero-dependency Web Audio synthesizer for all 6 game SFX events.
 * Works 100% offline with zero network downloads.
 */
export type SfxEvent =
  | 'dice'
  | 'yield'
  | 'build'
  | 'barbarianMove'
  | 'barbarianAttack'
  | 'victory';

let ctx: AudioContext | null = null;
let enabled = true;

export function setSoundEnabled(val: boolean): void {
  enabled = val;
}

function getContext(): AudioContext | null {
  if (!enabled || typeof window === 'undefined') return null;
  if (!ctx) {
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (AudioCtx) {
      ctx = new AudioCtx();
    }
  }
  if (ctx && ctx.state === 'suspended') {
    ctx.resume().catch(() => {});
  }
  return ctx;
}

function tone(
  ac: AudioContext,
  freq: number,
  duration: number,
  type: OscillatorType,
  gainVal: number,
  delay = 0
): void {
  const now = ac.currentTime + delay;
  const osc = ac.createOscillator();
  const gain = ac.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(freq, now);
  gain.gain.setValueAtTime(0.001, now);
  gain.gain.exponentialRampToValueAtTime(gainVal, now + 0.015);
  gain.gain.exponentialRampToValueAtTime(0.0001, now + duration);
  osc.connect(gain);
  gain.connect(ac.destination);
  osc.start(now);
  osc.stop(now + duration + 0.02);
}

export function playSfx(event: SfxEvent): void {
  const ac = getContext();
  if (!ac) return;

  switch (event) {
    case 'dice':
      tone(ac, 320, 0.06, 'triangle', 0.14, 0);
      tone(ac, 460, 0.05, 'triangle', 0.12, 0.06);
      tone(ac, 280, 0.07, 'triangle', 0.15, 0.12);
      break;
    case 'yield':
      tone(ac, 523.25, 0.14, 'sine', 0.11, 0);
      tone(ac, 659.25, 0.18, 'sine', 0.11, 0.07);
      break;
    case 'build':
      tone(ac, 180, 0.11, 'triangle', 0.18, 0);
      tone(ac, 392, 0.16, 'sine', 0.1, 0.06);
      break;
    case 'barbarianMove':
      tone(ac, 130, 0.22, 'sawtooth', 0.08, 0);
      tone(ac, 110, 0.26, 'sawtooth', 0.07, 0.12);
      break;
    case 'barbarianAttack':
      tone(ac, 146.8, 0.35, 'sawtooth', 0.14, 0);
      tone(ac, 110, 0.45, 'sawtooth', 0.15, 0.16);
      tone(ac, 92.5, 0.55, 'sawtooth', 0.14, 0.34);
      break;
    case 'victory':
      tone(ac, 523.25, 0.2, 'triangle', 0.15, 0);
      tone(ac, 659.25, 0.2, 'triangle', 0.15, 0.13);
      tone(ac, 783.99, 0.22, 'triangle', 0.16, 0.26);
      tone(ac, 1046.5, 0.55, 'triangle', 0.18, 0.4);
      break;
  }
}
