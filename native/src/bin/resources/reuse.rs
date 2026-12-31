use crate::files::{Source, plain, write};
use anyhow::{Result, ensure};
use rayon::prelude::*;
use serde_json::json;
use std::{
    collections::HashSet,
    fs,
    path::{Path, PathBuf},
    time::Instant,
};

fn scratch(id: &str) -> Result<PathBuf> {
    ensure!(
        id.len() == 36
            && id
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_'),
        "bad run id"
    );
    plain(Path::new("temp"))?;
    Ok(Path::new("temp").join(format!("rust-assets-{id}")))
}

// Called before the normal Creator clean. The current build starts with a
// completely empty output tree even when a previous tree is available.
pub fn park(assets: &Path, id: &str) -> Result<serde_json::Value> {
    if !assets.try_exists()? {
        return Ok(json!({"parked":false}));
    }
    for p in assets.ancestors().filter(|p| !p.as_os_str().is_empty()) {
        plain(p)?;
    }
    let dir = scratch(id)?;
    fs::create_dir(&dir)?;
    if let Err(err) = fs::rename(assets, dir.join("previous")) {
        let _ = fs::remove_dir(&dir);
        return Err(err.into());
    }
    Ok(json!({"parked":true}))
}

pub(crate) fn walk(dir: &Path, paths: &mut Vec<PathBuf>, folders: &mut Vec<PathBuf>) -> Result<()> {
    plain(dir)?;
    for entry in fs::read_dir(dir)? {
        let e = entry?;
        let ty = e.file_type()?;
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            ensure!(
                e.metadata()?.file_attributes() & 0x400 == 0,
                "reparse point {:?}",
                e.path()
            );
        }
        ensure!(
            ty.is_file() || ty.is_dir(),
            "unexpected entry {:?}",
            e.path()
        );
        if ty.is_dir() {
            walk(&e.path(), paths, folders)?;
            folders.push(e.path());
        } else {
            paths.push(e.path());
        }
    }
    Ok(())
}

pub fn merge(fresh: &Path, id: &str, batch: &super::files::Output) -> Result<serde_json::Value> {
    let dir = scratch(id)?;
    plain(&dir)?;
    let previous = dir.join("previous");
    for p in fresh.ancestors().filter(|p| !p.as_os_str().is_empty()) {
        plain(p)?;
    }
    ensure!(
        dir.canonicalize()?.parent() == Some(Path::new("temp").canonicalize()?.as_path()),
        "invalid scratch"
    );
    let start = Instant::now();
    let mut old = Vec::new();
    let mut old_dirs = Vec::new();
    walk(&previous, &mut old, &mut old_dirs)?;
    let mut other = Vec::new();
    let mut fresh_dirs = Vec::new();
    walk(fresh, &mut other, &mut fresh_dirs)?;
    let mut retained = HashSet::new();
    for folder in fresh_dirs {
        let target = previous.join(folder.strip_prefix(fresh)?);
        fs::create_dir_all(&target)?;
        retained.insert(target);
    }
    let mut remaining: HashSet<_> = old.into_iter().collect();
    let mut seen = HashSet::new();
    let mut jobs = Vec::new();
    // Carry over this run's scripts, atlas textures and CCON files. Reject
    // collisions before any thread can update a previous output file.
    let extras = other.iter().map(|p| (p.as_path(), Source::File(p)));
    for (dest, source) in batch.entries().chain(extras) {
        let target = previous.join(dest.strip_prefix(fresh)?);
        ensure!(
            seen.insert(target.to_string_lossy().to_lowercase()),
            "conflicting file {dest:?}"
        );
        let exists = remaining.remove(&target);
        if !exists && !retained.contains(target.parent().unwrap()) {
            fs::create_dir_all(target.parent().unwrap())?;
        }
        for folder in target.ancestors().skip(1) {
            if folder == previous || !retained.insert(folder.to_path_buf()) {
                break;
            }
        }
        jobs.push((target, source, exists));
    }
    let mut reused = write(&jobs[..batch.json.len()])?;
    let json_ms = start.elapsed().as_millis();
    let copy = Instant::now();
    reused += write(&jobs[batch.json.len()..])?;
    let copy_ms = copy.elapsed().as_millis();
    remaining.par_iter().try_for_each(fs::remove_file)?;
    // An empty old language bundle can still be mistaken for an active one.
    // walk returned child directories before their parents.
    let mut stale_dirs = 0;
    for folder in old_dirs {
        if !retained.contains(&folder) {
            fs::remove_dir(&folder)?;
            stale_dirs += 1;
        }
    }
    let spent = dir.join("fresh");
    fs::rename(fresh, &spent)?;
    if let Err(err) = fs::rename(&previous, fresh) {
        fs::rename(&spent, fresh)?;
        return Err(err.into());
    }
    ensure!(
        spent.canonicalize()?.parent() == Some(dir.canonicalize()?.as_path()),
        "bad cleanup path"
    );
    fs::remove_dir_all(&spent)?;
    fs::remove_dir(&dir)?;
    Ok(
        json!({"json":batch.json.len(),"copied":batch.copies.len(),"fresh":other.len(),
        "reused":reused,"written":seen.len()-reused,"stale":remaining.len(),"stale_dirs":stale_dirs,"json_ms":json_ms,"copy_ms":copy_ms}),
    )
}
