export const DB_FLOOR = -240;

export function dbToGain(db: number): number {
  return db <= DB_FLOOR ? 0 : Math.pow(10, db / 20);
}

export function gainToDb(gain: number): number {
  return gain <= 1e-12 ? DB_FLOOR : 20 * Math.log10(gain);
}

export function powerToDb(power: number): number {
  return power <= 1e-24 ? DB_FLOOR : 10 * Math.log10(power);
}

export function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}
