//! Opt-in, local-network EQ remote. The listener binds only after the user starts it.
//! Pairing uses a short-lived one-time code; the phone receives an in-memory bearer token.

use std::io::{Read, Write};
use std::net::{IpAddr, TcpListener, TcpStream, UdpSocket};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteBand {
    pub kind: String,
    pub freq: f64,
    pub gain_db: f64,
    pub q: f64,
    pub enabled: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteEq {
    pub enabled: bool,
    pub bands: Vec<RemoteBand>,
    pub preamp_db: f64,
    pub auto_preamp: bool,
    pub preset_name: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteStatus {
    pub active: bool,
    pub url: Option<String>,
    pub pairing_code: Option<String>,
}

#[derive(Default)]
struct State {
    active: bool,
    url: Option<String>,
    pairing_code: String,
    token: Option<String>,
    eq: Option<RemoteEq>,
    bad_pairs: u8,
    blocked_until: Option<Instant>,
}

#[derive(Clone, Default)]
pub struct RemoteServer {
    state: Arc<Mutex<State>>,
}

#[derive(Deserialize)]
struct PairRequest {
    code: String,
}

#[derive(Deserialize)]
struct EqRequest {
    enabled: bool,
    bands: Vec<RemoteBand>,
    #[serde(rename = "preampDb")]
    preamp_db: f64,
    #[serde(rename = "autoPreamp")]
    auto_preamp: bool,
    #[serde(rename = "presetName")]
    preset_name: Option<String>,
}

impl RemoteServer {
    pub fn start(&self, app: AppHandle) -> Result<RemoteStatus, String> {
        // The Settings panel can be opened in more than one window, or Start can
        // be clicked twice while its first invoke is still pending.
        if self.state.lock().map(|s| s.active).unwrap_or(false) {
            return Ok(self.status());
        }
        let listener = TcpListener::bind("0.0.0.0:0").map_err(|e| format!("could not start remote: {e}"))?;
        listener.set_nonblocking(true).map_err(|e| e.to_string())?;
        let port = listener.local_addr().map_err(|e| e.to_string())?.port();
        let ip = local_ip().ok_or_else(|| "could not determine this computer’s Wi-Fi address".to_string())?;
        let code = random_code()?;
        let url = format!("http://{ip}:{port}/");
        {
            let mut s = self.state.lock().map_err(|_| "remote state unavailable")?;
            s.active = true;
            s.url = Some(url.clone());
            s.pairing_code = code.clone();
            s.token = None;
            s.bad_pairs = 0;
            s.blocked_until = None;
        }
        let state = self.state.clone();
        let spawn = std::thread::Builder::new().name("veliq-lan-remote".into()).spawn(move || {
            while state.lock().map(|s| s.active).unwrap_or(false) {
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
                        let _ = stream.set_write_timeout(Some(Duration::from_secs(2)));
                        handle(&mut stream, &state, &app);
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => std::thread::sleep(Duration::from_millis(40)),
                    Err(_) => break,
                }
            }
        });
        if let Err(e) = spawn {
            self.stop();
            return Err(format!("could not start remote server: {e}"));
        }
        Ok(RemoteStatus { active: true, url: Some(url), pairing_code: Some(code) })
    }

    pub fn stop(&self) {
        if let Ok(mut s) = self.state.lock() {
            s.active = false;
            s.url = None;
            s.token = None;
            s.pairing_code.clear();
        }
    }

    pub fn status(&self) -> RemoteStatus {
        self.state.lock().map(|s| RemoteStatus {
            active: s.active,
            url: s.url.clone(),
            pairing_code: (!s.pairing_code.is_empty()).then(|| s.pairing_code.clone()),
        }).unwrap_or_default()
    }

    pub fn publish_eq(&self, eq: RemoteEq) {
        if let Ok(mut s) = self.state.lock() { s.eq = Some(eq); }
    }
}

fn local_ip() -> Option<IpAddr> {
    let socket = UdpSocket::bind("0.0.0.0:0").ok()?;
    socket.connect("192.0.2.1:80").ok()?;
    socket.local_addr().ok().map(|a| a.ip()).filter(|ip| !ip.is_loopback())
}

fn random_hex(bytes: usize) -> Result<String, String> {
    let mut data = vec![0u8; bytes];
    #[cfg(unix)]
    {
        use std::io::Read as _;
        std::fs::File::open("/dev/urandom").and_then(|mut f| f.read_exact(&mut data))
            .map_err(|e| format!("secure random source unavailable: {e}"))?;
    }
    #[cfg(windows)]
    {
        #[link(name = "bcrypt")]
        extern "system" {
            fn BCryptGenRandom(algorithm: *mut std::ffi::c_void, buffer: *mut u8, len: u32, flags: u32) -> i32;
        }
        let status = unsafe { BCryptGenRandom(std::ptr::null_mut(), data.as_mut_ptr(), data.len() as u32, 0x0000_0002) };
        if status != 0 { return Err(format!("secure random source unavailable (Windows status {status})")); }
    }
    Ok(data.iter().map(|b| format!("{b:02x}")).collect())
}

fn random_code() -> Result<String, String> {
    let mut bytes = [0u8; 4];
    #[cfg(unix)]
    {
        use std::io::Read as _;
        std::fs::File::open("/dev/urandom").and_then(|mut f| f.read_exact(&mut bytes))
            .map_err(|e| format!("secure random source unavailable: {e}"))?;
    }
    #[cfg(windows)]
    {
        #[link(name = "bcrypt")]
        extern "system" { fn BCryptGenRandom(algorithm: *mut std::ffi::c_void, buffer: *mut u8, len: u32, flags: u32) -> i32; }
        let status = unsafe { BCryptGenRandom(std::ptr::null_mut(), bytes.as_mut_ptr(), bytes.len() as u32, 0x0000_0002) };
        if status != 0 { return Err(format!("secure random source unavailable (Windows status {status})")); }
    }
    Ok(format!("{:06}", u32::from_ne_bytes(bytes) % 1_000_000))
}

fn handle(stream: &mut TcpStream, state: &Arc<Mutex<State>>, app: &AppHandle) {
    let mut buf = Vec::with_capacity(4096);
    let mut chunk = [0u8; 4096];
    let (header_end, content_len) = loop {
        let Ok(n) = stream.read(&mut chunk) else { return };
        if n == 0 { respond(stream, 400, "text/plain", "bad request"); return; }
        buf.extend_from_slice(&chunk[..n]);
        if buf.len() > 20 * 1024 { respond(stream, 413, "text/plain", "request too large"); return; }
        if let Some(end) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            let header = String::from_utf8_lossy(&buf[..end]);
            let len = header.lines().find_map(|l| l.to_ascii_lowercase().strip_prefix("content-length: ").and_then(|v| v.parse::<usize>().ok())).unwrap_or(0);
            if len > 16 * 1024 { respond(stream, 413, "text/plain", "request too large"); return; }
            if buf.len() >= end + 4 + len { break (end, len); }
        }
    };
    let head = String::from_utf8_lossy(&buf[..header_end]);
    let mut lines = head.lines();
    let mut first = lines.next().unwrap_or("").split_whitespace();
    let method = first.next().unwrap_or("");
    let path = first.next().unwrap_or("");
    let auth = lines.find_map(|l| l.strip_prefix("Authorization: Bearer ").or_else(|| l.strip_prefix("authorization: Bearer ")));
    let body = match std::str::from_utf8(&buf[header_end + 4..header_end + 4 + content_len]) {
        Ok(body) => body,
        Err(_) => { respond(stream, 400, "text/plain", "invalid request encoding"); return; }
    };
    match (method, path) {
        ("GET", "/") => respond(stream, 200, "text/html; charset=utf-8", REMOTE_HTML),
        ("POST", "/api/pair") => {
            let Ok(req) = serde_json::from_str::<PairRequest>(body) else { respond(stream, 400, "text/plain", "invalid pairing request"); return; };
            let Ok(mut s) = state.lock() else { respond(stream, 503, "text/plain", "unavailable"); return; };
            if !s.active || s.blocked_until.is_some_and(|t| t > Instant::now()) { respond(stream, 429, "text/plain", "pairing temporarily unavailable"); return; }
            if req.code != s.pairing_code {
                s.bad_pairs = s.bad_pairs.saturating_add(1);
                if s.bad_pairs >= 5 { s.blocked_until = Some(Instant::now() + Duration::from_secs(60)); s.bad_pairs = 0; }
                respond(stream, 401, "text/plain", "incorrect pairing code"); return;
            }
            match random_hex(32) {
                Ok(token) => { s.token = Some(token.clone()); s.pairing_code.clear(); respond_json(stream, 200, &serde_json::json!({"token":token})); }
                Err(e) => respond(stream, 503, "text/plain", &e),
            }
        }
        ("GET", "/api/state") => {
            let Ok(s) = state.lock() else { respond(stream, 503, "text/plain", "unavailable"); return; };
            if !authorized(&s, auth) { respond(stream, 401, "text/plain", "pair this device first"); return; }
            respond_json(stream, 200, &serde_json::json!({"eq":s.eq}));
        }
        ("POST", "/api/eq") => {
            let Ok(mut s) = state.lock() else { respond(stream, 503, "text/plain", "unavailable"); return; };
            if !authorized(&s, auth) { respond(stream, 401, "text/plain", "pair this device first"); return; }
            let Ok(req) = serde_json::from_str::<EqRequest>(body) else { respond(stream, 400, "text/plain", "invalid EQ settings"); return; };
            if req.bands.len() > 10 || !req.preamp_db.is_finite() || req.bands.iter().any(|b| !b.freq.is_finite() || !b.gain_db.is_finite() || !b.q.is_finite() || !(20.0..=20_000.0).contains(&b.freq) || !(0.1..=24.0).contains(&b.q) || !["bell", "lowShelf", "highShelf", "lowCut", "highCut"].contains(&b.kind.as_str())) {
                respond(stream, 422, "text/plain", "EQ settings are outside supported limits"); return;
            }
            let eq = RemoteEq { enabled: req.enabled, bands: req.bands, preamp_db: req.preamp_db.clamp(-24.0, 6.0), auto_preamp: req.auto_preamp, preset_name: req.preset_name };
            s.eq = Some(eq.clone());
            drop(s);
            let _ = app.emit("veliq://remote-eq", eq);
            respond(stream, 204, "text/plain", "");
        }
        _ => respond(stream, 404, "text/plain", "not found"),
    }
}

fn authorized(state: &State, auth: Option<&str>) -> bool {
    state.active && state.token.as_deref().zip(auth).is_some_and(|(a, b)| a == b)
}

fn respond_json(stream: &mut TcpStream, status: u16, body: &serde_json::Value) {
    let s = body.to_string();
    respond(stream, status, "application/json", &s);
}

fn respond(stream: &mut TcpStream, status: u16, content_type: &str, body: &str) {
    let label = match status { 200 => "OK", 204 => "No Content", 400 => "Bad Request", 401 => "Unauthorized", 404 => "Not Found", 413 => "Payload Too Large", 422 => "Unprocessable Entity", 429 => "Too Many Requests", _ => "Service Unavailable" };
    let _ = write!(stream, "HTTP/1.1 {status} {label}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\nX-Content-Type-Options: nosniff\r\n\r\n{body}", body.len());
}

const REMOTE_HTML: &str = r###"<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="theme-color" content="#0a0b0e"><title>VELIQ EQ Remote</title><style>
*{box-sizing:border-box}body{margin:0;background:#0a0b0e;color:#eef2f8;font:15px system-ui,sans-serif}main{max-width:760px;margin:auto;padding:20px}header,.row,.band{display:flex;align-items:center;gap:10px}header{justify-content:space-between}h1{font-size:20px}.card{background:#12151c;border:1px solid #29303a;border-radius:14px;padding:14px;margin:12px 0}button,input,select{background:#0b0d12;color:inherit;border:1px solid #36404e;border-radius:8px;padding:9px;font:inherit}button{cursor:pointer}input[type=number]{width:100%;min-width:72px}input[type=checkbox]{width:20px;height:20px;accent-color:#00e5ff}#bands{display:grid;gap:8px}.band{display:grid;grid-template-columns:26px 36px minmax(100px,1.3fr) repeat(3,minmax(75px,1fr)) 36px;border-bottom:1px solid #29303a;padding:8px 0}.muted{color:#9ba6b7;font-size:13px}.led{display:inline-block;width:8px;height:8px;background:#00e5ff;border-radius:50%}canvas{width:100%;height:220px;background:#090b10;border-radius:9px}.row{flex-wrap:wrap}.error{color:#ff9090}@media(max-width:600px){main{padding:12px}.band{grid-template-columns:24px 30px 1.1fr 1fr 1fr 1fr 34px;gap:5px}.band input,.band select{padding:7px 4px;min-width:0;font-size:12px}.kind{display:none}}
</style><main><header><h1>VELIQ · Parametric EQ Remote</h1><span id="status" class="muted">Not paired</span></header><section id="pair" class="card"><p>Enter the 6-digit pairing code shown in VELIQ on your computer.</p><div class="row"><input id="code" inputmode="numeric" autocomplete="one-time-code" maxlength="6" placeholder="6-digit code"><button id="pairButton">Pair device</button></div><p id="message" class="muted"></p></section><section id="editor" hidden><div class="card"><div class="row"><label><input id="enabled" type="checkbox"> EQ enabled</label><button id="add">+ Band</button><button id="save">Save settings to player</button></div><p id="preset" class="muted"></p></div><div class="card"><canvas id="graph" width="720" height="220"></canvas><p class="muted">Tap a band row to edit it. The curve shows the equalizer response.</p></div><div id="bands" class="card"></div></section></main><script>
let token=localStorage.getItem('veliq-remote-token'),eq=null,dirty=false;const $=id=>document.getElementById(id);const kinds=[['bell','Peak'],['lowShelf','Low shelf'],['highShelf','High shelf'],['lowCut','Low pass'],['highCut','High pass']];
function msg(t,err=false){$('message').textContent=t;$('message').className=err?'error':''}function auth(){return token?{Authorization:'Bearer '+token}:{} }
async function pair(){try{const r=await fetch('/api/pair',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({code:$('code').value.trim()})});if(!r.ok)throw Error(await r.text());token=(await r.json()).token;localStorage.setItem('veliq-remote-token',token);$('pair').hidden=true;$('editor').hidden=false;msg('Paired');await refresh()}catch(e){msg(String(e),true)}}
async function refresh(){if(!token)return;try{const r=await fetch('/api/state',{headers:auth()});if(r.status===401){token=null;localStorage.removeItem('veliq-remote-token');$('pair').hidden=false;$('editor').hidden=true;return}const d=await r.json();if(d.eq&&!dirty){eq=d.eq;render()}$('status').textContent=dirty?'Unsaved changes':'Connected'}catch{$('status').textContent='Reconnecting…'}}
function render(){if(!eq)return;$('enabled').checked=eq.enabled;$('preset').textContent=eq.presetName||'Custom settings · same EQ applied to every channel';$('bands').replaceChildren();eq.bands.forEach((b,i)=>{const row=document.createElement('div');row.className='band';row.innerHTML='<span class="led"></span><b>'+(i+1)+'</b><select aria-label="Filter type">'+kinds.map(([v,n])=>'<option value="'+v+'" '+(b.kind===v?'selected':'')+'>'+n+'</option>').join('')+'</select><input aria-label="Frequency Hz" type="number" min="20" max="20000" step="1" value="'+b.freq+'"><input aria-label="Gain dB" type="number" min="-12" max="12" step="0.1" value="'+b.gainDb+'"><input aria-label="Q" type="number" min="0.1" max="24" step="0.05" value="'+b.q+'"><input aria-label="Band enabled" type="checkbox" '+(b.enabled?'checked':'')+'><button aria-label="Remove band">×</button>';const fields=row.querySelectorAll('select,input');fields[0].onchange=e=>{b.kind=e.target.value;dirty=true;draw()};fields[1].oninput=e=>{b.freq=Number(e.target.value);dirty=true;draw()};fields[2].oninput=e=>{b.gainDb=Number(e.target.value);dirty=true;draw()};fields[3].oninput=e=>{b.q=Number(e.target.value);dirty=true;draw()};fields[4].onchange=e=>{b.enabled=e.target.checked;dirty=true;draw()};row.querySelector('button').onclick=()=>{eq.bands.splice(i,1);dirty=true;render()};$('bands').append(row)});draw()}
function draw(){const c=$('graph'),x=c.getContext('2d'),w=c.width,h=c.height;x.clearRect(0,0,w,h);for(let db=-12;db<=12;db+=6){const y=h/2-db/24*h;x.strokeStyle='#29303a';x.beginPath();x.moveTo(36,y);x.lineTo(w-8,y);x.stroke()}for(let i=0;i<eq.bands.length;i++){const b=eq.bands[i],freq=Math.max(20,Math.min(20000,b.freq)),px=36+Math.log(freq/20)/Math.log(1000)*(w-44);x.fillStyle=['#4fd1e8','#a78bfa','#f59e9e','#f6c177','#8bd49c'][i%5];x.beginPath();x.arc(px,h/2-b.gainDb/24*h,5,0,Math.PI*2);x.fill()}x.strokeStyle='#00e5ff';x.lineWidth=2;x.beginPath();x.moveTo(36,h/2);for(let i=1;i<200;i++){let f=20*Math.pow(1000,i/200),db=0;for(const b of eq.bands){if(!b.enabled||b.kind==='lowCut'||b.kind==='highCut')continue;const width=Math.max(.08,1/(b.q||1));const d=Math.log2(f/b.freq);db+=b.gainDb*Math.exp(-.5*Math.pow(d/width,2))}const px=36+i/200*(w-44),py=h/2-Math.max(-12,Math.min(12,db))/24*h;x.lineTo(px,py)}x.stroke()}
async function save(){try{eq.enabled=$('enabled').checked;const r=await fetch('/api/eq',{method:'POST',headers:{...auth(),'Content-Type':'application/json'},body:JSON.stringify(eq)});if(!r.ok)throw Error(await r.text());dirty=false;$('status').textContent='Saved to player';setTimeout(refresh,600)}catch(e){$('status').textContent=String(e)}}
$('pairButton').onclick=pair;$('save').onclick=save;$('enabled').onchange=e=>{eq.enabled=e.target.checked;dirty=true;$('status').textContent='Unsaved changes'};$('add').onclick=()=>{if(eq.bands.length<10){eq.bands.push({kind:'bell',freq:1000,gainDb:0,q:1,enabled:true});dirty=true;render()}};if(token){$('pair').hidden=true;$('editor').hidden=false;refresh()}setInterval(refresh,1200);
</script>"###;
