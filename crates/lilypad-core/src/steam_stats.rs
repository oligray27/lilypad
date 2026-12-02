//! Steam achievement unlocks read from the Steam client's local stats cache, for games added to
//! Steam without a licence (SteamTools/LuaTools `config/stplug-in/<appid>.lua`). Steam's Web API
//! can't report those, but the client still records them in `appcache/stats`:
//! `UserGameStatsSchema_<appid>.bin` maps each achievement to a stat id and bit, and
//! `UserGameStats_<accountId>_<appid>.bin` holds those stats' bitfields and unlock times. Both are
//! binary KeyValues. The backend overlays the uploaded unlocks onto the Steam result
//! (`backend/lib/games/localAchievements.js`).

use crate::api::FroglogClient;
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

/// A binary KeyValues value. Nodes keep their children in file order.
#[derive(Debug, Clone, PartialEq)]
pub enum Kv {
    Node(Vec<(String, Kv)>),
    Str(String),
    Int(i32),
    Float(f32),
    U64(u64),
}

impl Kv {
    fn get(&self, key: &str) -> Option<&Kv> {
        match self {
            Kv::Node(c) => c.iter().find(|(k, _)| k.eq_ignore_ascii_case(key)).map(|(_, v)| v),
            _ => None,
        }
    }

    fn as_i64(&self) -> Option<i64> {
        match self {
            Kv::Int(v) => Some(*v as i64),
            Kv::U64(v) => i64::try_from(*v).ok(),
            Kv::Str(s) => s.trim().parse().ok(),
            _ => None,
        }
    }

    fn as_str(&self) -> Option<&str> {
        match self {
            Kv::Str(s) => Some(s),
            _ => None,
        }
    }
}

const MAX_DEPTH: usize = 64;

struct Reader<'a> {
    buf: &'a [u8],
    pos: usize,
}

impl Reader<'_> {
    fn take(&mut self, n: usize) -> Result<&[u8], String> {
        let end = self.pos.checked_add(n).filter(|&e| e <= self.buf.len()).ok_or("Unexpected end of file")?;
        let s = &self.buf[self.pos..end];
        self.pos = end;
        Ok(s)
    }

    fn cstr(&mut self) -> Result<String, String> {
        let rest = &self.buf[self.pos..];
        let len = rest.iter().position(|&b| b == 0).ok_or("Unterminated string")?;
        let s = String::from_utf8_lossy(&rest[..len]).into_owned();
        self.pos += len + 1;
        Ok(s)
    }

    fn children(&mut self, depth: usize) -> Result<Vec<(String, Kv)>, String> {
        if depth > MAX_DEPTH {
            return Err("KeyValues nested too deeply".into());
        }
        let mut out = Vec::new();
        while self.pos < self.buf.len() {
            let t = self.take(1)?[0];
            if t == 0x08 {
                return Ok(out);
            }
            let key = self.cstr()?;
            let v = match t {
                0x00 => Kv::Node(self.children(depth + 1)?),
                0x01 => Kv::Str(self.cstr()?),
                0x02 => Kv::Int(i32::from_le_bytes(self.take(4)?.try_into().unwrap())),
                0x03 => Kv::Float(f32::from_le_bytes(self.take(4)?.try_into().unwrap())),
                0x07 => Kv::U64(u64::from_le_bytes(self.take(8)?.try_into().unwrap())),
                other => return Err(format!("Unsupported KeyValues type 0x{other:02x} (key \"{key}\")")),
            };
            out.push((key, v));
        }
        Ok(out)
    }
}

pub fn parse_kv(buf: &[u8]) -> Result<Kv, String> {
    Reader { buf, pos: 0 }.children(0).map(Kv::Node)
}

#[derive(Debug, Clone, PartialEq)]
pub struct SchemaAchievement {
    pub api: String,
    pub stat_id: u32,
    pub bit: u32,
}

/// Every achievement in a schema: stat nodes carrying a `bits` child, one entry per bit.
pub fn schema_achievements(schema: &Kv) -> Vec<SchemaAchievement> {
    fn walk(key: &str, node: &Kv, out: &mut Vec<SchemaAchievement>) {
        let Kv::Node(children) = node else { return };
        if let (Some(Kv::Node(bits)), Ok(stat_id)) = (node.get("bits"), key.parse::<u32>()) {
            for (bit_key, bit_val) in bits {
                let bit = bit_val.get("bit").and_then(Kv::as_i64).or_else(|| bit_key.parse().ok());
                let name = bit_val.get("name").and_then(Kv::as_str).filter(|s| !s.is_empty());
                if let (Some(bit), Some(name)) = (bit, name) {
                    if (0..32).contains(&bit) && !out.iter().any(|a| a.api == name) {
                        out.push(SchemaAchievement { api: name.to_string(), stat_id, bit: bit as u32 });
                    }
                }
            }
        }
        for (k, v) in children {
            walk(k, v, out);
        }
    }
    let mut out = Vec::new();
    walk("", schema, &mut out);
    out
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct UserStat {
    pub data: u32,
    /// Unlock time (Unix seconds) by bit.
    pub times: HashMap<u32, i64>,
}

/// The user's integer stats by stat id, from nodes carrying an int `data` child.
pub fn user_stats(user: &Kv) -> HashMap<u32, UserStat> {
    fn walk(key: &str, node: &Kv, out: &mut HashMap<u32, UserStat>) {
        let Kv::Node(children) = node else { return };
        if let (Some(Kv::Int(data)), Ok(stat_id)) = (node.get("data"), key.parse::<u32>()) {
            let mut times = HashMap::new();
            if let Some(Kv::Node(t)) = node.get("AchievementTimes") {
                for (bit, v) in t {
                    if let (Ok(bit), Some(ts)) = (bit.parse::<u32>(), v.as_i64()) {
                        times.insert(bit, ts);
                    }
                }
            }
            out.insert(stat_id, UserStat { data: *data as u32, times });
        }
        for (k, v) in children {
            walk(k, v, out);
        }
    }
    let mut out = HashMap::new();
    walk("", user, &mut out);
    out
}

/// Unlocked achievements by API name, with their unlock time (0 when unknown).
pub fn unlocks(schema: &[SchemaAchievement], stats: &HashMap<u32, UserStat>) -> BTreeMap<String, i64> {
    schema
        .iter()
        .filter_map(|a| {
            let stat = stats.get(&a.stat_id)?;
            ((stat.data >> a.bit) & 1 == 1).then(|| (a.api.clone(), stat.times.get(&a.bit).copied().unwrap_or(0)))
        })
        .collect()
}

pub fn stats_dir(steam_root: &Path) -> PathBuf {
    steam_root.join("appcache").join("stats")
}

/// Appids with a SteamTools lua in `config/stplug-in`, i.e. games Steam's Web API can't report.
pub fn unlicensed_appids(steam_root: &Path) -> Vec<u32> {
    let Ok(entries) = std::fs::read_dir(steam_root.join("config").join("stplug-in")) else { return Vec::new() };
    let mut ids: Vec<u32> = entries
        .flatten()
        .filter_map(|e| {
            let p = e.path();
            if !p.extension().is_some_and(|x| x.eq_ignore_ascii_case("lua")) {
                return None;
            }
            p.file_stem()?.to_str()?.parse().ok()
        })
        .collect();
    ids.sort_unstable();
    ids
}

/// The most recently written `UserGameStats_<accountId>_<appid>.bin`: (account id, path, mtime secs).
pub fn latest_user_stats_file(stats_dir: &Path, appid: u32) -> Option<(String, PathBuf, u64)> {
    let suffix = format!("_{appid}.bin");
    std::fs::read_dir(stats_dir)
        .ok()?
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().into_string().ok()?;
            let account = name.strip_prefix("UserGameStats_")?.strip_suffix(&suffix)?;
            if account.is_empty() || !account.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            let mtime = e.metadata().ok()?.modified().ok()?.duration_since(UNIX_EPOCH).ok()?.as_secs();
            Some((account.to_string(), e.path(), mtime))
        })
        .max_by_key(|(_, _, m)| *m)
}

#[derive(Debug, Clone, PartialEq)]
pub struct GameUnlocks {
    pub appid: u32,
    pub account_id: String,
    pub unlocks: BTreeMap<String, i64>,
}

/// One game's unlocks, or None when its user stats or schema file is missing or unreadable.
pub fn read_game(stats_dir: &Path, appid: u32) -> Option<GameUnlocks> {
    let (account_id, user_path, _) = latest_user_stats_file(stats_dir, appid)?;
    let schema_buf = std::fs::read(stats_dir.join(format!("UserGameStatsSchema_{appid}.bin"))).ok()?;
    let schema = schema_achievements(&parse_kv(&schema_buf).ok()?);
    let stats = user_stats(&parse_kv(&std::fs::read(user_path).ok()?).ok()?);
    Some(GameUnlocks { appid, account_id, unlocks: unlocks(&schema, &stats) })
}

/// Uploads the unlocks of every unlicensed game whose stats file changed since its last upload.
/// `state_path` remembers each appid's uploaded file mtime. Returns how many games were sent.
pub fn sync(client: &FroglogClient, steam_root: &Path, state_path: &Path) -> usize {
    let dir = stats_dir(steam_root);
    let mut state: HashMap<String, u64> = std::fs::read(state_path)
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default();
    let mut sent = 0;
    let mut changed = false;
    for appid in unlicensed_appids(steam_root) {
        let Some((_, _, mtime)) = latest_user_stats_file(&dir, appid) else { continue };
        if state.get(&appid.to_string()) == Some(&mtime) {
            continue;
        }
        let Some(game) = read_game(&dir, appid) else { continue };
        match client.upload_local_achievements(&game.account_id, appid, &game.unlocks) {
            Ok(()) => sent += 1,
            // 409: no Steam account linked, or the stats belong to another account. Retried when the file changes.
            Err(e) if e.starts_with("409") => log::info!("[LilyPad] local achievements for {appid} not taken: {e}"),
            Err(e) => {
                log::warn!("[LilyPad] local achievements upload failed for {appid}: {e}");
                continue;
            }
        }
        state.insert(appid.to_string(), mtime);
        changed = true;
    }
    if changed {
        if let Ok(json) = serde_json::to_vec(&state) {
            let _ = std::fs::write(state_path, json);
        }
    }
    sent
}

#[cfg(test)]
mod tests {
    use super::*;

    fn node(b: &mut Vec<u8>, key: &str) {
        b.push(0x00);
        b.extend(key.as_bytes());
        b.push(0);
    }
    fn end(b: &mut Vec<u8>) {
        b.push(0x08);
    }
    fn s(b: &mut Vec<u8>, key: &str, v: &str) {
        b.push(0x01);
        b.extend(key.as_bytes());
        b.push(0);
        b.extend(v.as_bytes());
        b.push(0);
    }
    fn int(b: &mut Vec<u8>, key: &str, v: i32) {
        b.push(0x02);
        b.extend(key.as_bytes());
        b.push(0);
        b.extend(v.to_le_bytes());
    }

    fn schema_bin() -> Vec<u8> {
        let mut b = Vec::new();
        node(&mut b, "123");
        node(&mut b, "stats");
        node(&mut b, "1");
        s(&mut b, "type", "4");
        node(&mut b, "bits");
        for (i, name) in ["ACH_A", "ACH_B", "ACH_C"].iter().enumerate() {
            node(&mut b, &i.to_string());
            s(&mut b, "name", name);
            int(&mut b, "bit", i as i32);
            end(&mut b);
        }
        end(&mut b); // bits
        end(&mut b); // 1
        end(&mut b); // stats
        end(&mut b); // 123
        end(&mut b);
        b
    }

    fn user_bin() -> Vec<u8> {
        let mut b = Vec::new();
        node(&mut b, "cache");
        int(&mut b, "crc", 42);
        node(&mut b, "1");
        int(&mut b, "data", 0b101);
        node(&mut b, "AchievementTimes");
        int(&mut b, "0", 1_700_000_000);
        end(&mut b);
        end(&mut b);
        end(&mut b);
        end(&mut b);
        b
    }

    #[test]
    fn schema_bits_map_to_api_names() {
        let schema = schema_achievements(&parse_kv(&schema_bin()).unwrap());
        assert_eq!(schema.len(), 3);
        assert_eq!(schema[2], SchemaAchievement { api: "ACH_C".into(), stat_id: 1, bit: 2 });
    }

    #[test]
    fn unlocked_bits_with_times() {
        let schema = schema_achievements(&parse_kv(&schema_bin()).unwrap());
        let stats = user_stats(&parse_kv(&user_bin()).unwrap());
        let got = unlocks(&schema, &stats);
        assert_eq!(got.len(), 2);
        assert_eq!(got["ACH_A"], 1_700_000_000);
        assert_eq!(got["ACH_C"], 0);
        assert!(!got.contains_key("ACH_B"));
    }

    #[test]
    fn truncated_and_unknown_types_error() {
        let mut b = schema_bin();
        b.truncate(20);
        assert!(parse_kv(&b).is_err());
        assert!(parse_kv(&[0x05, b'k', 0]).is_err());
    }

    #[test]
    fn reads_game_from_stats_dir() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("UserGameStatsSchema_123.bin"), schema_bin()).unwrap();
        std::fs::write(dir.path().join("UserGameStats_555_123.bin"), user_bin()).unwrap();
        std::fs::write(dir.path().join("UserGameStats_555_1234.bin"), b"x").unwrap();
        let g = read_game(dir.path(), 123).unwrap();
        assert_eq!(g.account_id, "555");
        assert_eq!(g.unlocks.len(), 2);
        assert!(read_game(dir.path(), 999).is_none());
    }

    /// Prints what the real Steam install holds; `cargo test real_steam_stats -- --ignored --nocapture`.
    #[test]
    #[ignore]
    fn real_steam_stats() {
        let root = crate::steam::find_steam_root().expect("Steam not found");
        let dir = stats_dir(&root);
        for appid in unlicensed_appids(&root) {
            match read_game(&dir, appid) {
                Some(g) => println!("{appid} (account {}): {} unlocked {:?}", g.account_id, g.unlocks.len(), g.unlocks),
                None => println!("{appid}: no stats/schema"),
            }
        }
    }
}
