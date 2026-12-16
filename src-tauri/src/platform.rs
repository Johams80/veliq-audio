//! Output-device facts and controls that cpal does not expose: transport type
//! (HDMI / Bluetooth / built-in headphones), exclusive (hog) mode, the device's
//! nominal sample rate, and route-change notifications. macOS uses the CoreAudio
//! HAL directly; other platforms report honestly that these are unavailable.

use serde::Serialize;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceInfo {
    pub name: String,
    /// builtin | usb | hdmi | displayport | bluetooth | airplay | thunderbolt | aggregate | virtual | other
    pub transport: String,
    /// Built-in output currently routed to the headphone jack.
    pub headphones: bool,
    pub is_default: bool,
    pub nominal_rate: f64,
    /// Supported nominal sample-rate ranges (min, max) in Hz.
    pub rates: Vec<(f64, f64)>,
    /// Process id holding exclusive access, or -1.
    pub hog_pid: i32,
}

/// Sample format negotiated on the CoreAudio HAL input bus.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StreamSampleFormat {
    Int32,
    Float64,
    Float32,
}

impl StreamSampleFormat {
    pub fn bits(self) -> u32 {
        match self {
            StreamSampleFormat::Int32 => 32,
            StreamSampleFormat::Float64 => 64,
            StreamSampleFormat::Float32 => 32,
        }
    }

    pub fn is_float(self) -> bool {
        !matches!(self, StreamSampleFormat::Int32)
    }

    pub fn label(self) -> &'static str {
        match self {
            StreamSampleFormat::Int32 => "32-bit int",
            StreamSampleFormat::Float64 => "64-bit float",
            StreamSampleFormat::Float32 => "32-bit float",
        }
    }
}

/// Timestamped trace line in the terminal (and native-build.log), for diagnosing output problems.
pub fn trace(msg: impl AsRef<str>) {
    use std::sync::OnceLock;
    use std::time::Instant;
    static T0: OnceLock<Instant> = OnceLock::new();
    let t = T0.get_or_init(Instant::now).elapsed().as_secs_f64();
    eprintln!("VELIQ {t:8.3}s  {}", msg.as_ref());
}

/// Live counters from the direct output callback, for diagnosing silence.
#[derive(Default)]
pub struct IoStats {
    pub calls: std::sync::atomic::AtomicU64,
    /// Peak absolute sample written since last read (f32 bits).
    pub peak: std::sync::atomic::AtomicU32,
    /// Buffers / channels / frames of the last callback, packed.
    pub layout: std::sync::atomic::AtomicU64,
}

/// The format the device's hardware actually runs at.
#[derive(Clone, Copy, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PhysFormat {
    pub bits: u32,
    pub float: bool,
    pub rate: f64,
}

/// The device's own (hardware) volume control, in dB.
#[derive(Clone, Copy, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct HwVolume {
    pub db: f64,
    pub min_db: f64,
    pub max_db: f64,
    pub muted: bool,
}

#[cfg(target_os = "macos")]
pub use mac::*;

#[cfg(not(target_os = "macos"))]
pub use other::*;

#[cfg(not(target_os = "macos"))]
mod other {
    use super::{DeviceInfo, StreamSampleFormat};
    pub const EXCLUSIVE_SUPPORTED: bool = false;
    pub fn list_output_devices() -> Vec<DeviceInfo> {
        Vec::new()
    }
    pub fn set_exclusive(_name: &str, _take: bool) -> Result<bool, String> {
        Err("exclusive output is implemented for macOS in this build".into())
    }
    pub fn device_id(_name: &str) -> Option<u32> {
        None
    }
    pub fn release_hog_id(_id: u32) -> bool {
        false
    }
    pub fn set_nominal_rate(_name: &str, _rate: f64) -> Option<f64> {
        None
    }
    pub fn actual_buffer_frames(_name: &str) -> Option<u32> {
        None
    }
    pub fn nominal_rate(_name: &str) -> Option<f64> {
        None
    }
    pub fn start_route_listener(_on_change: Box<dyn Fn() + Send + Sync>) {}
    pub fn hw_volume(_name: &str) -> Option<super::HwVolume> {
        None
    }
    pub fn set_hw_volume(_name: &str, _db: Option<f64>) -> bool {
        false
    }
    pub fn watch_devices() {}
    pub fn device_present(_name: &str) -> bool {
        false
    }
    pub fn probe_all_outputs() -> String {
        String::new()
    }
    pub fn can_start(_name: &str, _rate: f64) -> bool {
        true
    }
    pub fn device_rates(_name: &str) -> Vec<(f64, f64)> {
        Vec::new()
    }
    pub fn device_channels(_name: &str) -> usize { 2 }
    pub fn best_physical_format(_name: &str, _rate: f64) -> Option<super::PhysFormat> {
        None
    }
    pub fn default_output_name() -> Option<String> {
        None
    }
    /// Direct hardware output is macOS-only in this build; other platforms use cpal.
    pub struct HalStream;
    impl HalStream {
        pub fn stats(&self) -> std::sync::Arc<super::IoStats> {
            std::sync::Arc::new(super::IoStats::default())
        }
        pub fn stream_format(&self) -> StreamSampleFormat {
            StreamSampleFormat::Float32
        }
        pub fn start(
            _name: &str,
            _rate: f64,
            _frames: u32,
            _render: Box<dyn FnMut(&mut [f64]) + Send>,
        ) -> Result<(HalStream, bool), String> {
            Err("direct hardware output is implemented for macOS only".into())
        }
        pub fn start_channels(
            _name: &str,
            _rate: f64,
            _frames: u32,
            _channels: u16,
            _render: Box<dyn FnMut(&mut [f64]) + Send>,
        ) -> Result<(HalStream, bool), String> {
            Err("direct hardware output is implemented for macOS only".into())
        }
    }
    pub fn set_default_output(_name: &str) -> bool {
        false
    }
    pub fn probe(_name: &str) -> String {
        String::new()
    }
}

#[cfg(target_os = "macos")]
mod mac {
    use super::DeviceInfo;
    use super::{HwVolume, PhysFormat, StreamSampleFormat};
    use core_foundation_sys::base::CFRelease;
    use core_foundation_sys::string::{kCFStringEncodingUTF8, CFStringGetCString, CFStringRef};
    use coreaudio_sys::{
        AURenderCallbackStruct, AudioBufferList, AudioComponentDescription, AudioComponentFindNext,
        AudioComponentInstanceDispose, AudioComponentInstanceNew, AudioObjectAddPropertyListener,
        AudioObjectGetPropertyData, AudioObjectGetPropertyDataSize, AudioObjectHasProperty,
        AudioObjectID, AudioObjectIsPropertySettable, AudioObjectPropertyAddress,
        AudioObjectSetPropertyData, AudioOutputUnitStart, AudioOutputUnitStop,
        AudioStreamBasicDescription, AudioStreamRangedDescription, AudioTimeStamp, AudioUnit,
        AudioUnitInitialize, AudioUnitRenderActionFlags, AudioUnitSetProperty,
        AudioUnitUninitialize, AudioValueRange, OSStatus,
    };
    use std::collections::HashSet;
    use std::os::raw::{c_char, c_void};
    use std::sync::{Mutex, OnceLock};

    pub const EXCLUSIVE_SUPPORTED: bool = true;

    const fn fourcc(s: &[u8; 4]) -> u32 {
        ((s[0] as u32) << 24) | ((s[1] as u32) << 16) | ((s[2] as u32) << 8) | (s[3] as u32)
    }
    const SYSTEM: AudioObjectID = 1; // kAudioObjectSystemObject
    const GLOBAL: u32 = fourcc(b"glob");
    const OUTPUT: u32 = fourcc(b"outp");
    const DEVICES: u32 = fourcc(b"dev#");
    const DEFAULT_OUT: u32 = fourcc(b"dOut");
    const NAME: u32 = fourcc(b"lnam");
    const TRANSPORT: u32 = fourcc(b"tran");
    const STREAMS: u32 = fourcc(b"stm#");
    const NOMINAL_RATE: u32 = fourcc(b"nsrt");
    const AVAILABLE_RATES: u32 = fourcc(b"nsr#");
    const HOG: u32 = fourcc(b"oink");
    const DATA_SOURCE: u32 = fourcc(b"ssrc");
    const VOLUME_SCALAR: u32 = fourcc(b"volm");
    const VOLUME_DB: u32 = fourcc(b"vdb ");
    const VOLUME_RANGE_DB: u32 = fourcc(b"vdb#");
    const MUTE: u32 = fourcc(b"mute");
    /// kAudioHardwareServiceDeviceProperty_VirtualMainVolume: the control the volume keys use.
    const VIRTUAL_MAIN: u32 = fourcc(b"vmvc");
    const SCALAR_TO_DB: u32 = fourcc(b"v2db");
    const PHYS_FORMAT: u32 = fourcc(b"pft ");
    const PHYS_FORMATS: u32 = fourcc(b"pfta");
    const LPCM: u32 = fourcc(b"lpcm");
    const FLAG_FLOAT: u32 = 1;
    const FLAG_SIGNED_INT: u32 = 1 << 2;
    const FLAG_PACKED: u32 = 1 << 3;
    const BUFFER_FRAME_SIZE: u32 = fourcc(b"fsiz");

    fn addr(selector: u32, scope: u32) -> AudioObjectPropertyAddress {
        AudioObjectPropertyAddress {
            mSelector: selector,
            mScope: scope,
            mElement: 0,
        }
    }

    fn size_of_prop(id: AudioObjectID, a: &AudioObjectPropertyAddress) -> Option<u32> {
        let mut size = 0u32;
        let st: OSStatus =
            unsafe { AudioObjectGetPropertyDataSize(id, a, 0, std::ptr::null(), &mut size) };
        (st == 0).then_some(size)
    }

    fn get<T: Copy>(id: AudioObjectID, selector: u32, scope: u32) -> Option<T> {
        let a = addr(selector, scope);
        // SAFETY: only used with plain-old-data CoreAudio types (integers, f64, structs of f64).
        let mut v: T = unsafe { std::mem::zeroed() };
        let mut size = std::mem::size_of::<T>() as u32;
        let st = unsafe {
            AudioObjectGetPropertyData(
                id,
                &a,
                0,
                std::ptr::null(),
                &mut size,
                &mut v as *mut T as *mut c_void,
            )
        };
        (st == 0).then_some(v)
    }

    fn set<T: Copy>(id: AudioObjectID, selector: u32, scope: u32, v: T) -> bool {
        let a = addr(selector, scope);
        let st = unsafe {
            AudioObjectSetPropertyData(
                id,
                &a,
                0,
                std::ptr::null(),
                std::mem::size_of::<T>() as u32,
                &v as *const T as *const c_void,
            )
        };
        st == 0
    }

    fn get_vec<T: Copy>(id: AudioObjectID, selector: u32, scope: u32) -> Vec<T> {
        let a = addr(selector, scope);
        let Some(bytes) = size_of_prop(id, &a) else {
            return Vec::new();
        };
        let n = bytes as usize / std::mem::size_of::<T>();
        // SAFETY: plain-old-data CoreAudio types only.
        let mut v: Vec<T> = vec![unsafe { std::mem::zeroed() }; n];
        let mut size = bytes;
        let st = unsafe {
            AudioObjectGetPropertyData(
                id,
                &a,
                0,
                std::ptr::null(),
                &mut size,
                v.as_mut_ptr() as *mut c_void,
            )
        };
        if st != 0 {
            return Vec::new();
        }
        v.truncate(size as usize / std::mem::size_of::<T>());
        v
    }

    fn name_of(id: AudioObjectID) -> String {
        let a = addr(NAME, GLOBAL);
        let mut s: CFStringRef = std::ptr::null();
        let mut size = std::mem::size_of::<CFStringRef>() as u32;
        let st = unsafe {
            AudioObjectGetPropertyData(
                id,
                &a,
                0,
                std::ptr::null(),
                &mut size,
                &mut s as *mut CFStringRef as *mut c_void,
            )
        };
        if st != 0 || s.is_null() {
            return format!("Device {id}");
        }
        let mut buf = [0 as c_char; 512];
        let ok = unsafe {
            CFStringGetCString(s, buf.as_mut_ptr(), buf.len() as _, kCFStringEncodingUTF8)
        };
        unsafe { CFRelease(s as *const c_void) };
        if ok == 0 {
            return format!("Device {id}");
        }
        unsafe { std::ffi::CStr::from_ptr(buf.as_ptr()) }
            .to_string_lossy()
            .into_owned()
    }

    fn has_output(id: AudioObjectID) -> bool {
        size_of_prop(id, &addr(STREAMS, OUTPUT)).is_some_and(|s| s > 0)
    }

    fn transport_name(t: u32) -> &'static str {
        match &t.to_be_bytes() {
            b"bltn" => "builtin",
            b"usb " => "usb",
            b"hdmi" => "hdmi",
            b"dprt" => "displayport",
            b"blue" | b"blea" => "bluetooth",
            b"airp" => "airplay",
            b"thun" => "thunderbolt",
            b"grup" | b"aggr" => "aggregate",
            b"virt" => "virtual",
            _ => "other",
        }
    }

    fn output_ids() -> Vec<AudioObjectID> {
        get_vec::<AudioObjectID>(SYSTEM, DEVICES, GLOBAL)
            .into_iter()
            .filter(|&id| has_output(id))
            .collect()
    }

    fn find(name: &str) -> Option<AudioObjectID> {
        output_ids().into_iter().find(|&id| name_of(id) == name)
    }

    pub fn list_output_devices() -> Vec<DeviceInfo> {
        let default = get::<AudioObjectID>(SYSTEM, DEFAULT_OUT, GLOBAL).unwrap_or(0);
        output_ids()
            .into_iter()
            .map(|id| {
                let transport =
                    transport_name(get::<u32>(id, TRANSPORT, GLOBAL).unwrap_or(0)).to_string();
                let headphones = transport == "builtin"
                    && get::<u32>(id, DATA_SOURCE, OUTPUT) == Some(fourcc(b"hdpn"));
                let rates = get_vec::<AudioValueRange>(id, AVAILABLE_RATES, GLOBAL)
                    .into_iter()
                    .map(|r| (r.mMinimum, r.mMaximum))
                    .collect();
                DeviceInfo {
                    name: name_of(id),
                    transport,
                    headphones,
                    is_default: id == default,
                    nominal_rate: get::<f64>(id, NOMINAL_RATE, GLOBAL).unwrap_or(0.0),
                    rates,
                    hog_pid: get::<i32>(id, HOG, GLOBAL).unwrap_or(-1),
                }
            })
            .collect()
    }

    /// Take (or release) exclusive "hog" access. Returns whether this process now holds it.
    pub fn device_id(name: &str) -> Option<u32> {
        find(name)
    }

    /// Give back exclusive access by device ID: works when the device has just vanished (headphones
    /// unplugged), where a lookup by name no longer finds it.
    pub fn release_hog_id(id: u32) -> bool {
        let me = std::process::id() as i32;
        match get::<i32>(id, HOG, GLOBAL) {
            Some(owner) if owner == me => set::<i32>(id, HOG, GLOBAL, -1),
            _ => false,
        }
    }

    pub fn set_exclusive(name: &str, take: bool) -> Result<bool, String> {
        let id = find(name).ok_or_else(|| format!("output device “{name}” not found"))?;
        let me = std::process::id() as i32;
        let owner = get::<i32>(id, HOG, GLOBAL).unwrap_or(-1);
        if take {
            if owner == me {
                return Ok(true);
            }
            if owner != -1 {
                return Err(format!(
                    "“{name}” is held exclusively by another app (pid {owner})"
                ));
            }
            // Writing our pid takes hog mode (CoreAudio toggles; read back to be sure).
            set::<i32>(id, HOG, GLOBAL, me);
        } else if owner == me {
            set::<i32>(id, HOG, GLOBAL, -1);
        }
        Ok(get::<i32>(id, HOG, GLOBAL) == Some(me))
    }

    /// Ask the device to run at `rate`; returns the rate it actually runs at afterwards.
    pub fn set_nominal_rate(name: &str, rate: f64) -> Option<f64> {
        let id = find(name)?;
        if get::<f64>(id, NOMINAL_RATE, GLOBAL) != Some(rate) {
            set::<f64>(id, NOMINAL_RATE, GLOBAL, rate);
            // The change is asynchronous; give the hardware a moment to settle.
            for _ in 0..50 {
                if get::<f64>(id, NOMINAL_RATE, GLOBAL) == Some(rate) {
                    break;
                }
                std::thread::sleep(std::time::Duration::from_millis(10));
            }
        }
        get::<f64>(id, NOMINAL_RATE, GLOBAL)
    }

    pub fn actual_buffer_frames(name: &str) -> Option<u32> {
        get::<u32>(find(name)?, BUFFER_FRAME_SIZE, GLOBAL)
    }

    pub fn nominal_rate(name: &str) -> Option<f64> {
        get::<f64>(find(name)?, NOMINAL_RATE, GLOBAL)
    }

    fn addr_el(selector: u32, scope: u32, element: u32) -> AudioObjectPropertyAddress {
        AudioObjectPropertyAddress {
            mSelector: selector,
            mScope: scope,
            mElement: element,
        }
    }

    fn settable(id: AudioObjectID, a: &AudioObjectPropertyAddress) -> bool {
        if unsafe { AudioObjectHasProperty(id, a) } == 0 {
            return false;
        }
        let mut ok: u8 = 0;
        let st = unsafe { AudioObjectIsPropertySettable(id, a, &mut ok as *mut u8 as *mut _) };
        st == 0 && ok != 0
    }

    fn get_el<T: Copy>(id: AudioObjectID, a: &AudioObjectPropertyAddress) -> Option<T> {
        // SAFETY: plain-old-data CoreAudio types only.
        let mut v: T = unsafe { std::mem::zeroed() };
        let mut size = std::mem::size_of::<T>() as u32;
        let st = unsafe {
            AudioObjectGetPropertyData(
                id,
                a,
                0,
                std::ptr::null(),
                &mut size,
                &mut v as *mut T as *mut c_void,
            )
        };
        (st == 0).then_some(v)
    }

    fn set_el<T: Copy>(id: AudioObjectID, a: &AudioObjectPropertyAddress, v: T) -> bool {
        let st = unsafe {
            AudioObjectSetPropertyData(
                id,
                a,
                0,
                std::ptr::null(),
                std::mem::size_of::<T>() as u32,
                &v as *const T as *const c_void,
            )
        };
        st == 0
    }

    enum VolCtl {
        /// Volume in dB on these elements (main element, or each channel).
        Db(Vec<u32>),
        /// Only the virtual main volume (a 0…1 scalar, as the volume keys use).
        Virtual,
    }

    fn volume_control(id: AudioObjectID) -> Option<VolCtl> {
        if settable(id, &addr_el(VOLUME_DB, OUTPUT, 0)) {
            return Some(VolCtl::Db(vec![0]));
        }
        let ch: Vec<u32> = (1..=2)
            .filter(|&e| settable(id, &addr_el(VOLUME_DB, OUTPUT, e)))
            .collect();
        if !ch.is_empty() {
            return Some(VolCtl::Db(ch));
        }
        settable(id, &addr_el(VIRTUAL_MAIN, OUTPUT, 0)).then_some(VolCtl::Virtual)
    }

    /// In-place value conversion properties (scalar <-> dB) on the first element that has them.
    fn convert(id: AudioObjectID, sel: u32, v: f32) -> Option<f32> {
        for el in 0..=2 {
            let a = addr_el(sel, OUTPUT, el);
            if unsafe { AudioObjectHasProperty(id, &a) } == 0 {
                continue;
            }
            let mut x = v;
            let mut size = std::mem::size_of::<f32>() as u32;
            let st = unsafe {
                AudioObjectGetPropertyData(
                    id,
                    &a,
                    0,
                    std::ptr::null(),
                    &mut size,
                    &mut x as *mut f32 as *mut c_void,
                )
            };
            if st == 0 && x.is_finite() {
                return Some(x);
            }
        }
        None
    }

    fn db_range(id: AudioObjectID) -> Option<AudioValueRange> {
        (0..=2).find_map(|el| get_el::<AudioValueRange>(id, &addr_el(VOLUME_RANGE_DB, OUTPUT, el)))
    }

    /// The device's own scalar -> dB curve (the one macOS uses), or a 40·log10 curve if it has none.
    fn scalar_to_db(id: AudioObjectID, scalar: f32) -> f64 {
        let s = scalar.clamp(0.0, 1.0);
        match convert(id, SCALAR_TO_DB, s) {
            Some(d) => (d as f64).max(-96.0),
            None if s > 0.0 => (40.0 * (s as f64).log10()).max(-96.0),
            None => -96.0,
        }
    }

    /// Exact inverse of `scalar_to_db` (bisection on the same curve), so a volume set in dB
    /// reads back as the same dB.
    fn db_to_scalar(id: AudioObjectID, db: f64) -> f32 {
        if db >= scalar_to_db(id, 1.0) {
            return 1.0;
        }
        if db <= scalar_to_db(id, 0.0) {
            return 0.0;
        }
        let (mut lo, mut hi) = (0.0f32, 1.0f32);
        for _ in 0..30 {
            let mid = 0.5 * (lo + hi);
            if scalar_to_db(id, mid) < db {
                lo = mid;
            } else {
                hi = mid;
            }
        }
        0.5 * (lo + hi)
    }

    /// The device's hardware volume, if it has one (built-in output and many USB devices do; HDMI usually not).
    pub fn hw_volume(name: &str) -> Option<HwVolume> {
        let id = find(name)?;
        let muted = get_el::<u32>(id, &addr_el(MUTE, OUTPUT, 0)).unwrap_or(0) != 0;
        match volume_control(id)? {
            VolCtl::Db(els) => {
                let db = get_el::<f32>(id, &addr_el(VOLUME_DB, OUTPUT, els[0]))? as f64;
                let range = db_range(id)?;
                Some(HwVolume {
                    db,
                    min_db: range.mMinimum,
                    max_db: range.mMaximum,
                    muted,
                })
            }
            VolCtl::Virtual => {
                let scalar = get_el::<f32>(id, &addr_el(VIRTUAL_MAIN, OUTPUT, 0))?;
                Some(HwVolume {
                    db: scalar_to_db(id, scalar),
                    min_db: scalar_to_db(id, 0.0),
                    max_db: scalar_to_db(id, 1.0),
                    muted,
                })
            }
        }
    }

    /// Set the hardware volume in dB (clamped to the device's range); `None` mutes.
    pub fn set_hw_volume(name: &str, db: Option<f64>) -> bool {
        let Some(id) = find(name) else { return false };
        let Some(ctl) = volume_control(id) else {
            return false;
        };
        let mute_addr = addr_el(MUTE, OUTPUT, 0);
        let can_mute = settable(id, &mute_addr);
        let (min_db, max_db) = db_range(id).map_or((-60.0, 0.0), |r| (r.mMinimum, r.mMaximum));
        if db.is_none() && can_mute {
            return set_el::<u32>(id, &mute_addr, 1);
        }
        let ok = match (db, &ctl) {
            (None, VolCtl::Db(els)) => els
                .iter()
                .all(|&e| set_el::<f32>(id, &addr_el(VOLUME_DB, OUTPUT, e), min_db as f32)),
            (None, VolCtl::Virtual) => set_el::<f32>(id, &addr_el(VIRTUAL_MAIN, OUTPUT, 0), 0.0),
            (Some(db), VolCtl::Db(els)) => {
                let v = db.clamp(min_db, max_db) as f32;
                els.iter()
                    .all(|&e| set_el::<f32>(id, &addr_el(VOLUME_DB, OUTPUT, e), v))
            }
            (Some(db), VolCtl::Virtual) => {
                let scalar = db_to_scalar(id, db);
                set_el::<f32>(
                    id,
                    &addr_el(VIRTUAL_MAIN, OUTPUT, 0),
                    scalar.clamp(0.0, 1.0),
                )
            }
        };
        ok && (db.is_none() || !can_mute || set_el::<u32>(id, &mute_addr, 0))
    }

    pub fn device_present(name: &str) -> bool {
        find(name).is_some()
    }

    /// Can this device be started right now? Plays silence on it for a moment (shared; does not
    /// touch any other stream).
    pub fn can_start(name: &str, rate: f64) -> bool {
        let calls = std::sync::Arc::new(std::sync::atomic::AtomicU64::new(0));
        let c2 = calls.clone();
        let render: Box<dyn FnMut(&mut [f64]) + Send> = Box::new(move |b: &mut [f64]| {
            b.fill(0.0);
            c2.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        });
        match HalStream::start_once(name, rate, 512, render) {
            Ok(s) => {
                std::thread::sleep(std::time::Duration::from_millis(80));
                drop(s);
                calls.load(std::sync::atomic::Ordering::Relaxed) > 0
            }
            Err(_) => false,
        }
    }

    /// Diagnostic: can each output device be started at all from this process? Plays silence
    /// for 300 ms on each and reports what CoreAudio says.
    pub fn probe_all_outputs() -> String {
        let mut out = Vec::new();
        for id in output_ids() {
            let name = name_of(id);
            let calls = std::sync::Arc::new(std::sync::atomic::AtomicU64::new(0));
            let c2 = calls.clone();
            let render: Box<dyn FnMut(&mut [f64]) + Send> = Box::new(move |b: &mut [f64]| {
                b.fill(0.0);
                c2.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            });
            let rate = get::<f64>(id, NOMINAL_RATE, GLOBAL).unwrap_or(44100.0);
            let r = match HalStream::start_once(&name, rate, 512, render) {
                Ok(s) => {
                    std::thread::sleep(std::time::Duration::from_millis(300));
                    let n = calls.load(std::sync::atomic::Ordering::Relaxed);
                    let fmt = s.stream_format().label();
                    drop(s);
                    format!("starts, {n} callbacks ({fmt})")
                }
                Err(e) => e,
            };
            out.push(format!("{name} (id {id}, {rate} Hz): {r}"));
        }
        out.join(" | ")
    }

    /// Nominal sample-rate ranges the device can run at (CoreAudio, also while held exclusively).
    pub fn device_rates(name: &str) -> Vec<(f64, f64)> {
        find(name)
            .map(|id| {
                get_vec::<AudioValueRange>(id, AVAILABLE_RATES, GLOBAL)
                    .into_iter()
                    .map(|r| (r.mMinimum, r.mMaximum))
                    .collect()
            })
            .unwrap_or_default()
    }

    /// Number of discrete output channels exposed by the device's active output streams.
    pub fn device_channels(name: &str) -> usize {
        find(name).map(|id| {
            get_vec::<AudioObjectID>(id, STREAMS, OUTPUT).into_iter()
                .filter_map(|stream| get::<AudioStreamBasicDescription>(stream, PHYS_FORMAT, GLOBAL))
                .map(|format| format.mChannelsPerFrame as usize).sum()
        }).unwrap_or(0)
    }

    fn first_output_stream(id: AudioObjectID) -> Option<AudioObjectID> {
        get_vec::<AudioObjectID>(id, STREAMS, OUTPUT)
            .first()
            .copied()
    }

    fn describe(f: &AudioStreamBasicDescription) -> PhysFormat {
        PhysFormat {
            bits: f.mBitsPerChannel,
            float: f.mFormatFlags & FLAG_FLOAT != 0,
            rate: f.mSampleRate,
        }
    }

    /// Switch the hardware to its highest-resolution PCM format at `rate` (e.g. 24-bit or 32-bit
    /// instead of 16-bit/24-bit) and return what it runs at afterwards.
    pub fn best_physical_format(name: &str, rate: f64) -> Option<PhysFormat> {
        const NON_MIXABLE: u32 = 1 << 6; // kAudioFormatFlagIsNonMixable
        let id = find(name)?;
        let st = first_output_stream(id)?;
        let cur = get::<AudioStreamBasicDescription>(st, PHYS_FORMAT, GLOBAL)?;
        // Only normal ("mixable") PCM formats: a non-mixable format bypasses CoreAudio's
        // conversion, and the device then refuses to start float/PCM output at all.
        let usable = |f: &AudioStreamBasicDescription| {
            f.mFormatID == LPCM && f.mFormatFlags & NON_MIXABLE == 0
        };
        let best = get_vec::<AudioStreamRangedDescription>(st, PHYS_FORMATS, GLOBAL)
            .into_iter()
            .filter(|d| {
                usable(&d.mFormat)
                    && d.mFormat.mChannelsPerFrame == cur.mChannelsPerFrame
                    && rate >= d.mSampleRateRange.mMinimum - 0.5
                    && rate <= d.mSampleRateRange.mMaximum + 0.5
            })
            .max_by_key(|d| {
                (
                    d.mFormat.mBitsPerChannel,
                    u32::from(d.mFormat.mFormatFlags & FLAG_FLOAT != 0),
                )
            });
        let needs_change = !usable(&cur)
            || (cur.mSampleRate - rate).abs() > 0.5
            || best.as_ref().is_some_and(|d| {
                d.mFormat.mBitsPerChannel > cur.mBitsPerChannel
            });
        if needs_change {
            if let Some(d) = best {
                let mut f = d.mFormat;
                f.mSampleRate = rate;
                let ok = set::<AudioStreamBasicDescription>(st, PHYS_FORMAT, GLOBAL, f);
                super::trace(format!(
                    "hardware format on “{name}” was {}-bit{}{}; set {}-bit{}: {ok}",
                    cur.mBitsPerChannel,
                    if cur.mFormatFlags & FLAG_FLOAT != 0 {
                        " float"
                    } else {
                        ""
                    },
                    if usable(&cur) { "" } else { " (non-mixable)" },
                    f.mBitsPerChannel,
                    if f.mFormatFlags & FLAG_FLOAT != 0 {
                        " float"
                    } else {
                        ""
                    }
                ));
                for _ in 0..30 {
                    match get::<AudioStreamBasicDescription>(st, PHYS_FORMAT, GLOBAL) {
                        Some(now) if usable(&now) && (now.mSampleRate - rate).abs() < 0.5 => break,
                        _ => std::thread::sleep(std::time::Duration::from_millis(10)),
                    }
                }
            }
        }
        get::<AudioStreamBasicDescription>(st, PHYS_FORMAT, GLOBAL).map(|f| describe(&f))
    }

    /// Make `name` the system default output (so the volume keys control it).
    pub fn set_default_output(name: &str) -> bool {
        let Some(id) = find(name) else { return false };
        set::<AudioObjectID>(SYSTEM, DEFAULT_OUT, GLOBAL, id)
    }

    /// One line of facts about a device's controls, for the trace.
    pub fn probe(name: &str) -> String {
        let Some(id) = find(name) else {
            return format!("“{name}” not found");
        };
        let s = |sel: u32, el: u32| {
            let a = addr_el(sel, OUTPUT, el);
            if settable(id, &a) {
                "w"
            } else if unsafe { AudioObjectHasProperty(id, &a) } != 0 {
                "r"
            } else {
                "-"
            }
        };
        format!(
            "“{name}” id {id}: vdb el0/1/2 {}{}{} · volm {}{}{} · vmvc {} · mute {} · hog pid {} · is default {}",
            s(VOLUME_DB, 0),
            s(VOLUME_DB, 1),
            s(VOLUME_DB, 2),
            s(VOLUME_SCALAR, 0),
            s(VOLUME_SCALAR, 1),
            s(VOLUME_SCALAR, 2),
            s(VIRTUAL_MAIN, 0),
            s(MUTE, 0),
            get::<i32>(id, HOG, GLOBAL).unwrap_or(-1),
            get::<AudioObjectID>(SYSTEM, DEFAULT_OUT, GLOBAL).unwrap_or(0) == id
        )
    }

    static ON_CHANGE: OnceLock<Box<dyn Fn() + Send + Sync>> = OnceLock::new();
    static WATCHED: Mutex<Option<HashSet<AudioObjectID>>> = Mutex::new(None);

    unsafe extern "C" fn listener(
        _id: AudioObjectID,
        _n: u32,
        _a: *const AudioObjectPropertyAddress,
        _ctx: *mut c_void,
    ) -> OSStatus {
        // Runs on a CoreAudio notification thread: only signal. Calling back into the HAL
        // from here (adding listeners, reading devices) can deadlock against the control thread.
        if let Some(cb) = ON_CHANGE.get() {
            cb();
        }
        0
    }

    const ALIVE: u32 = fourcc(b"livn");

    /// Listen to new devices' headphone-jack, liveness and volume changes. Call from the control thread.
    pub fn watch_devices() {
        let mut guard = WATCHED.lock().unwrap_or_else(|e| e.into_inner());
        let set = guard.get_or_insert_with(HashSet::new);
        for id in output_ids() {
            if set.insert(id) {
                let a = addr(DATA_SOURCE, OUTPUT);
                unsafe {
                    AudioObjectAddPropertyListener(id, &a, Some(listener), std::ptr::null_mut())
                };
                // Fires as a device dies (headphones pulled), before it leaves the device list.
                let a = addr(ALIVE, GLOBAL);
                unsafe {
                    AudioObjectAddPropertyListener(id, &a, Some(listener), std::ptr::null_mut())
                };
                // Volume keys and Control Center change the hardware volume: keep VELIQ's knob in step.
                for (sel, el) in [
                    (VOLUME_SCALAR, 0),
                    (VOLUME_SCALAR, 1),
                    (VOLUME_SCALAR, 2),
                    (VIRTUAL_MAIN, 0),
                    (MUTE, 0),
                ] {
                    let a = addr_el(sel, OUTPUT, el);
                    if unsafe { AudioObjectHasProperty(id, &a) } != 0 {
                        unsafe {
                            AudioObjectAddPropertyListener(
                                id,
                                &a,
                                Some(listener),
                                std::ptr::null_mut(),
                            )
                        };
                    }
                }
            }
        }
    }

    /// Calls `on_change` whenever outputs appear/disappear, the default output
    /// changes, or a built-in output switches between speakers and headphones.
    pub fn start_route_listener(on_change: Box<dyn Fn() + Send + Sync>) {
        if ON_CHANGE.set(on_change).is_err() {
            return;
        }
        for sel in [DEVICES, DEFAULT_OUT] {
            let a = addr(sel, GLOBAL);
            unsafe {
                AudioObjectAddPropertyListener(SYSTEM, &a, Some(listener), std::ptr::null_mut())
            };
        }
        watch_devices();
    }

    pub fn default_output_name() -> Option<String> {
        get::<AudioObjectID>(SYSTEM, DEFAULT_OUT, GLOBAL)
            .filter(|&id| id != 0)
            .map(name_of)
    }

    fn asbd(fmt: StreamSampleFormat, rate: f64, channels: u16) -> AudioStreamBasicDescription {
        let (flags, bits, bytes_per_sample) = match fmt {
            StreamSampleFormat::Int32 => (FLAG_SIGNED_INT | FLAG_PACKED, 32, 4),
            StreamSampleFormat::Float64 => (FLAG_FLOAT | FLAG_PACKED, 64, 8),
            StreamSampleFormat::Float32 => (FLAG_FLOAT | FLAG_PACKED, 32, 4),
        };
        let bpf = bytes_per_sample * channels as u32;
        AudioStreamBasicDescription {
            mSampleRate: rate,
            mFormatID: LPCM,
            mFormatFlags: flags,
            mBytesPerPacket: bpf,
            mFramesPerPacket: 1,
            mBytesPerFrame: bpf,
            mChannelsPerFrame: channels as u32,
            mBitsPerChannel: bits,
            mReserved: 0,
        }
    }

    /// Output to one specific CoreAudio device through Apple's HAL output unit, bound to that
    /// device by ID. Unlike a "default output" unit it never follows the system default
    /// elsewhere, and it plays while the device is held exclusively (hog mode). Negotiates
    /// 32-bit integer, 64-bit float, or 32-bit float stereo matching the hardware.
    pub struct HalStream {
        unit: AudioUnit,
        ctx: *mut HalCtx,
        stats: std::sync::Arc<super::IoStats>,
        format: StreamSampleFormat,
    }

    // The raw pointers are only used by the render callback (while running) and by Drop (after stopping).
    unsafe impl Send for HalStream {}

    struct HalCtx {
        render: Box<dyn FnMut(&mut [f64]) + Send>,
        stats: std::sync::Arc<super::IoStats>,
        format: StreamSampleFormat,
        channels: usize,
        scratch: Vec<f64>,
    }

    const MAX_FRAMES: usize = 16_384;
    const AU_CURRENT_DEVICE: u32 = 2000; // kAudioOutputUnitProperty_CurrentDevice
    const AU_STREAM_FORMAT: u32 = 8; // kAudioUnitProperty_StreamFormat
    const AU_RENDER_CALLBACK: u32 = 23; // kAudioUnitProperty_SetRenderCallback
    const AU_MAX_FRAMES: u32 = 14; // kAudioUnitProperty_MaximumFramesPerSlice
    const SCOPE_GLOBAL: u32 = 0;
    const SCOPE_INPUT: u32 = 1;

    unsafe extern "C" fn render_cb(
        ref_con: *mut c_void,
        _flags: *mut AudioUnitRenderActionFlags,
        _ts: *const AudioTimeStamp,
        _bus: u32,
        frames: u32,
        data: *mut AudioBufferList,
    ) -> OSStatus {
        if ref_con.is_null() || data.is_null() {
            return 0;
        }
        let ctx = &mut *(ref_con as *mut HalCtx);
        let abl = &mut *data;
        let bufs =
            std::slice::from_raw_parts_mut(abl.mBuffers.as_mut_ptr(), abl.mNumberBuffers as usize);
        if bufs.is_empty() || bufs[0].mData.is_null() {
            return 0;
        }
        let frames = (frames as usize).min(MAX_FRAMES);
        {
            use std::sync::atomic::Ordering::Relaxed;
            ctx.stats.calls.fetch_add(1, Relaxed);
            ctx.stats.layout.store(
                ((bufs.len() as u64) << 48)
                    | ((bufs[0].mNumberChannels as u64) << 32)
                    | frames as u64,
                Relaxed,
            );
        }
        let elem_bytes = if ctx.format == StreamSampleFormat::Float64 {
            8
        } else {
            4
        };
        let n = (bufs[0].mDataByteSize as usize / elem_bytes)
            .min(frames * ctx.channels)
            .min(ctx.scratch.len());
        let out = &mut ctx.scratch[..n];
        let render = &mut ctx.render;
        if std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| render(out))).is_err() {
            out.fill(0.0);
        }
        {
            use std::sync::atomic::Ordering::Relaxed;
            let pk = out.iter().fold(0.0f64, |m, v| m.max(v.abs())) as f32;
            if pk > f32::from_bits(ctx.stats.peak.load(Relaxed)) {
                ctx.stats.peak.store(pk.to_bits(), Relaxed);
            }
        }
        let dst = bufs[0].mData as *mut u8;
        match ctx.format {
            StreamSampleFormat::Int32 => {
                let ptr = dst as *mut i32;
                if (ptr as usize) % std::mem::align_of::<i32>() == 0 {
                    let slice = std::slice::from_raw_parts_mut(ptr, n);
                    for (d, &x) in slice.iter_mut().zip(out.iter()) {
                        *d = (x * 2_147_483_648.0)
                            .round()
                            .clamp(i32::MIN as f64, i32::MAX as f64) as i32;
                    }
                } else {
                    for (i, &x) in out.iter().enumerate() {
                        let s = (x * 2_147_483_648.0)
                            .round()
                            .clamp(i32::MIN as f64, i32::MAX as f64) as i32;
                        std::ptr::write_unaligned(ptr.add(i), s);
                    }
                }
            }
            StreamSampleFormat::Float64 => {
                let ptr = dst as *mut f64;
                if (ptr as usize) % std::mem::align_of::<f64>() == 0 {
                    let slice = std::slice::from_raw_parts_mut(ptr, n);
                    slice.copy_from_slice(out);
                } else {
                    for (i, &x) in out.iter().enumerate() {
                        std::ptr::write_unaligned(ptr.add(i), x);
                    }
                }
            }
            StreamSampleFormat::Float32 => {
                let ptr = dst as *mut f32;
                if (ptr as usize) % std::mem::align_of::<f32>() == 0 {
                    let slice = std::slice::from_raw_parts_mut(ptr, n);
                    for (d, &x) in slice.iter_mut().zip(out.iter()) {
                        *d = x as f32;
                    }
                } else {
                    for (i, &x) in out.iter().enumerate() {
                        std::ptr::write_unaligned(ptr.add(i), x as f32);
                    }
                }
            }
        }
        0
    }

    fn au_set<T>(unit: AudioUnit, prop: u32, scope: u32, v: &T) -> OSStatus {
        unsafe {
            AudioUnitSetProperty(
                unit,
                prop,
                scope,
                0,
                v as *const T as *const c_void,
                std::mem::size_of::<T>() as u32,
            )
        }
    }

    impl HalStream {
        /// Start playing `render` (interleaved stereo f64) on device `name`, which should already
        /// run at `rate`. One attempt, no retries (diagnostics).
        pub fn start_once(
            name: &str,
            rate: f64,
            frames: u32,
            render: Box<dyn FnMut(&mut [f64]) + Send>,
        ) -> Result<HalStream, String> {
            Self::start_tries(name, rate, frames, 2, render, 1).map(|(s, _)| s)
        }

        pub fn start_once_channels(name: &str, rate: f64, frames: u32, channels: u16, render: Box<dyn FnMut(&mut [f64]) + Send>) -> Result<HalStream, String> {
            Self::start_tries(name, rate, frames, channels, render, 1).map(|(s, _)| s)
        }

        pub fn start(
            name: &str,
            rate: f64,
            frames: u32,
            render: Box<dyn FnMut(&mut [f64]) + Send>,
        ) -> Result<(HalStream, bool), String> {
            Self::start_tries(name, rate, frames, 2, render, 30)
        }

        pub fn start_channels(name: &str, rate: f64, frames: u32, channels: u16, render: Box<dyn FnMut(&mut [f64]) + Send>) -> Result<(HalStream, bool), String> {
            Self::start_tries(name, rate, frames, channels, render, 30)
        }

        fn start_tries(
            name: &str,
            rate: f64,
            frames: u32,
            channels: u16,
            render: Box<dyn FnMut(&mut [f64]) + Send>,
            max_tries: u32,
        ) -> Result<(HalStream, bool), String> {
            let dev = find(name).ok_or_else(|| format!("output device “{name}” not found"))?;
            let fixed = set::<u32>(
                dev,
                BUFFER_FRAME_SIZE,
                GLOBAL,
                frames.min(MAX_FRAMES as u32),
            ) && get::<u32>(dev, BUFFER_FRAME_SIZE, GLOBAL) == Some(frames);
            let desc = AudioComponentDescription {
                componentType: fourcc(b"auou"),
                componentSubType: fourcc(b"ahal"),
                componentManufacturer: fourcc(b"appl"),
                componentFlags: 0,
                componentFlagsMask: 0,
            };
            let comp = unsafe { AudioComponentFindNext(std::ptr::null_mut(), &desc) };
            if comp.is_null() {
                return Err("Apple's HAL output unit is not available".into());
            }
            let phys_float = first_output_stream(dev)
                .and_then(|st| get::<AudioStreamBasicDescription>(st, PHYS_FORMAT, GLOBAL))
                .is_some_and(|f| f.mFormatFlags & FLAG_FLOAT != 0);
            let candidates: &[StreamSampleFormat] = if phys_float {
                &[StreamSampleFormat::Float64, StreamSampleFormat::Float32]
            } else {
                &[
                    StreamSampleFormat::Int32,
                    StreamSampleFormat::Float64,
                    StreamSampleFormat::Float32,
                ]
            };

            let mut opt_render = Some(render);
            let mut last_err = String::new();
            for attempt in 0..max_tries {
                for &fmt in candidates {
                    let mut unit: AudioUnit = std::ptr::null_mut();
                    let st = unsafe { AudioComponentInstanceNew(comp, &mut unit) };
                    if st != 0 || unit.is_null() {
                        last_err = format!(
                            "could not create an output unit (CoreAudio error {st})"
                        );
                        continue;
                    }
                    let st = au_set(unit, AU_CURRENT_DEVICE, SCOPE_GLOBAL, &dev);
                    if st != 0 {
                        unsafe { AudioComponentInstanceDispose(unit) };
                        last_err = format!("could not bind to “{name}” (CoreAudio error {st})");
                        continue;
                    }
                    let st = au_set(unit, AU_STREAM_FORMAT, SCOPE_INPUT, &asbd(fmt, rate, channels));
                    if st != 0 {
                        unsafe { AudioComponentInstanceDispose(unit) };
                        last_err = format!(
                            "could not set {} {channels}-channel PCM on “{name}” (CoreAudio error {st})",
                            fmt.label()
                        );
                        continue;
                    }
                    let max = MAX_FRAMES as u32;
                    let _ = au_set(unit, AU_MAX_FRAMES, SCOPE_GLOBAL, &max);
                    let stats = std::sync::Arc::new(super::IoStats::default());
                    let ctx = Box::into_raw(Box::new(HalCtx {
                        render: opt_render.take().expect("render closure"),
                        stats: stats.clone(),
                        format: fmt,
                        channels: channels as usize,
                        scratch: vec![0.0f64; MAX_FRAMES * channels as usize],
                    }));
                    let cb = AURenderCallbackStruct {
                        inputProc: Some(render_cb),
                        inputProcRefCon: ctx as *mut c_void,
                    };
                    let st = au_set(unit, AU_RENDER_CALLBACK, SCOPE_INPUT, &cb);
                    if st != 0 {
                        unsafe { AudioComponentInstanceDispose(unit) };
                        opt_render = Some(unsafe { Box::from_raw(ctx) }.render);
                        last_err = format!("could not attach to “{name}” (CoreAudio error {st})");
                        continue;
                    }
                    let mut st = unsafe { AudioUnitInitialize(unit) };
                    if st == 0 {
                        st = unsafe { AudioOutputUnitStart(unit) };
                    }
                    if st == 0 {
                        if attempt > 0 {
                            super::trace(format!(
                                "“{name}” started after {} attempts as {} (device alive {:?}, running somewhere {:?}, hog pid {:?})",
                                attempt + 1,
                                fmt.label(),
                                get::<u32>(dev, fourcc(b"livn"), GLOBAL),
                                get::<u32>(dev, fourcc(b"gone"), GLOBAL),
                                get::<i32>(dev, HOG, GLOBAL)
                            ));
                        } else {
                            super::trace(format!(
                                "“{name}” HAL stream format: {} at {rate} Hz",
                                fmt.label()
                            ));
                        }
                        return Ok((HalStream { unit, ctx, stats, format: fmt }, fixed));
                    }
                    unsafe {
                        AudioOutputUnitStop(unit);
                        AudioUnitUninitialize(unit);
                        AudioComponentInstanceDispose(unit);
                    }
                    opt_render = Some(unsafe { Box::from_raw(ctx) }.render);
                    last_err = format!("could not start “{name}” (CoreAudio error {st})");
                }
                if attempt + 1 < max_tries {
                    std::thread::sleep(std::time::Duration::from_millis(50));
                }
            }
            Err(last_err)
        }

        pub fn stats(&self) -> std::sync::Arc<super::IoStats> {
            self.stats.clone()
        }

        pub fn stream_format(&self) -> StreamSampleFormat {
            self.format
        }
    }

    impl Drop for HalStream {
        fn drop(&mut self) {
            unsafe {
                // Stop is synchronous from outside the render thread.
                AudioOutputUnitStop(self.unit);
                AudioUnitUninitialize(self.unit);
                AudioComponentInstanceDispose(self.unit);
                drop(Box::from_raw(self.ctx));
            }
        }
    }
}
