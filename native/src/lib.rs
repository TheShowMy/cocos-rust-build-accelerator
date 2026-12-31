use napi_derive::napi;
mod atlas;
mod users;

#[napi]
pub fn atlas_users(input: String) -> napi::Result<String> {
    let request =
        serde_json::from_str(&input).map_err(|e| napi::Error::from_reason(e.to_string()))?;
    serde_json::to_string(&users::index(&request))
        .map_err(|e| napi::Error::from_reason(e.to_string()))
}

#[napi]
pub fn plan_atlas(input: String) -> napi::Result<String> {
    let request =
        serde_json::from_str(&input).map_err(|e| napi::Error::from_reason(e.to_string()))?;
    let plan = atlas::plan(request).map_err(|e| napi::Error::from_reason(e.to_string()))?;
    serde_json::to_string(&plan).map_err(|e| napi::Error::from_reason(e.to_string()))
}
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    fs,
    path::PathBuf,
};

/// A per-build cache of pure, source-map-free compiler steps. Never stores a bundle.
#[napi]
pub struct StageCache {
    file: PathBuf,
    scope: Sha256,
    entries: HashMap<String, String>,
    used: HashSet<String>,
    dirty: bool,
}

fn decode(bytes: &[u8]) -> Option<HashMap<String, String>> {
    let (digest, json) = bytes.split_at_checked(32)?;
    if Sha256::digest(json).as_slice() != digest {
        return None;
    }
    serde_json::from_slice(json).ok()
}

#[napi]
impl StageCache {
    #[napi(constructor)]
    pub fn new(file: String, context: String) -> Self {
        let entries = fs::read(&file)
            .ok()
            .and_then(|b| decode(&b))
            .unwrap_or_default();
        let mut scope = Sha256::new();
        scope.update(b"creator-3.8.8-release-v1");
        scope.update(Sha256::digest(context.as_bytes()));
        Self {
            file: file.into(),
            scope,
            entries,
            used: HashSet::new(),
            dirty: false,
        }
    }

    #[napi]
    pub fn key(&self, identity: String, source: String) -> String {
        let mut digest = self.scope.clone();
        digest.update((identity.len() as u64).to_le_bytes());
        digest.update(identity.as_bytes());
        digest.update(source.as_bytes());
        format!("{:x}", digest.finalize())
    }

    #[napi]
    pub fn get(&mut self, key: String) -> Option<String> {
        let result = self.entries.get(&key)?.clone();
        self.used.insert(key);
        Some(result)
    }

    #[napi]
    pub fn put(&mut self, key: String, code: String) {
        self.used.insert(key.clone());
        self.entries.insert(key, code);
        self.dirty = true;
    }

    #[napi]
    pub fn commit(&mut self) -> napi::Result<()> {
        if !self.dirty {
            return Ok(());
        }
        self.entries.retain(|id, _| self.used.contains(id));
        let mut bytes = vec![0; 32];
        serde_json::to_writer(&mut bytes, &self.entries)
            .map_err(|e| napi::Error::from_reason(e.to_string()))?;
        let digest = Sha256::digest(&bytes[32..]);
        bytes[..32].copy_from_slice(&digest);
        let temp = self
            .file
            .with_extension(format!("{}.tmp", std::process::id()));
        fs::write(&temp, bytes)
            .and_then(|_| fs::rename(&temp, &self.file))
            .map_err(|e| napi::Error::from_reason(e.to_string()))?;
        self.dirty = false;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cache_roundtrip_edit_options_pruning_and_corruption() {
        let file = std::env::temp_dir()
            .join(format!(
                "cocos-bench-test-{}-{}.json",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap()
                    .as_nanos()
            ))
            .to_str()
            .unwrap()
            .to_owned();
        let open = |ctx: &str| StageCache::new(file.clone(), ctx.to_owned());
        let key = |c: &StageCache, source: &str| c.key("ts:/a.ts".to_owned(), source.to_owned());
        let mut c = open("a");
        let k = key(&c, "old");
        assert_ne!(k, c.key("ts:/b.ts".to_owned(), "old".to_owned()));
        c.put(k.clone(), "old code".to_owned());
        c.commit().unwrap();
        let mut c = open("a");
        assert_eq!(c.get(k.clone()).as_deref(), Some("old code"));
        assert_ne!(k, key(&open("b"), "old"));
        let mut c = open("a");
        let edited = key(&c, "new");
        assert!(c.get(edited.clone()).is_none());
        c.put(edited.clone(), "new code".to_owned());
        c.commit().unwrap();
        assert!(open("a").get(k).is_none());
        let mut bytes = fs::read(&file).unwrap();
        bytes[32] ^= 1;
        fs::write(&file, bytes).unwrap();
        assert!(open("a").get(edited).is_none());
        fs::remove_file(file).unwrap();
    }
}
