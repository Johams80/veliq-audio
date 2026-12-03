//! dB / gain helpers (same floors as the TypeScript engine).

pub const DB_FLOOR: f64 = -240.0;

pub fn db_to_gain(db: f64) -> f64 {
    if db <= DB_FLOOR {
        0.0
    } else {
        10f64.powf(db / 20.0)
    }
}

pub fn gain_to_db(gain: f64) -> f64 {
    if gain <= 1e-12 {
        DB_FLOOR
    } else {
        20.0 * gain.log10()
    }
}

pub fn power_to_db(power: f64) -> f64 {
    if power <= 1e-24 {
        DB_FLOOR
    } else {
        10.0 * power.log10()
    }
}
