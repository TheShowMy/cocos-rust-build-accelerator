use anyhow::{Context, Result, ensure};
use rayon::prelude::*;
use serde::Deserialize;
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{
    borrow::Cow,
    collections::HashSet,
    fs,
    io::{self, Write},
    path::{Component, Path, PathBuf},
    time::Instant,
};

pub fn plain(path: &Path) -> Result<()> {
    let meta = fs::symlink_metadata(path)?;
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        ensure!(
            meta.file_attributes() & 0x400 == 0,
            "reparse point {path:?}"
        );
    }
    ensure!(meta.is_file() || meta.is_dir(), "unexpected entry {path:?}");
    Ok(())
}

fn components(path: &Path) -> Result<()> {
    ensure!(
        path.is_relative()
            && path.components().all(|p| matches!(p, Component::Normal(_)))
            && !path.as_os_str().to_string_lossy().contains(':'),
        "unsafe relative path {path:?}"
    );
    Ok(())
}

// A project's pretty-printed release cache can exceed the worker's IPC limit.
// Hash its current bytes in place. Creator still computes every serialization.
pub fn digests(paths: &[String]) -> Result<Vec<Option<String>>> {
    for name in paths {
        let path = Path::new(name);
        components(path)?;
        ensure!(
            path.starts_with("temp/asset-db") && path.ends_with("build1.0.1/release.json"),
            "unsupported cache entry"
        );
    }
    Ok(paths
        .par_iter()
        .map(|name| {
            let bytes = fs::read(name).ok()?;
            Some(format!("{:x}", Sha256::digest(bytes)))
        })
        .collect())
}

// Exact live inputs only. An absent or unreadable entry becomes a Creator miss.
// Bytes stay untouched (including floating point and escaped characters).
pub fn read(paths: &[String]) -> Result<()> {
    let mut out = io::BufWriter::with_capacity(1024 * 1024, io::stdout().lock());
    for name in paths {
        let path = Path::new(name);
        components(path)?;
        ensure!(
            path.starts_with("library") || path.starts_with("temp/asset-db"),
            "unsupported input"
        );
    }
    // Indexed parallel iteration preserves the request order. Bound the number
    // of live buffers instead of keeping the whole library in memory.
    for chunk in paths.chunks(2048) {
        let files: Vec<_> = chunk
            .par_iter()
            .map(|p| fs::read(p).unwrap_or_default())
            .collect();
        for bytes in files {
            out.write_all(&u32::try_from(bytes.len())?.to_le_bytes())?;
            out.write_all(&bytes)?;
        }
    }
    out.flush()?;
    Ok(())
}

#[derive(Deserialize)]
pub struct Output {
    pub json: Vec<(String, String)>,
    pub copies: Vec<(String, String)>,
    reuse: Option<String>,
}

pub enum Source<'a> {
    Text(&'a str),
    File(&'a Path),
}

impl Output {
    pub fn entries(&self) -> impl Iterator<Item = (&Path, Source<'_>)> {
        self.json
            .iter()
            .map(|(path, text)| (Path::new(path), Source::Text(text)))
            .chain(
                self.copies
                    .iter()
                    .map(|(src, dest)| (Path::new(dest), Source::File(Path::new(src)))),
            )
    }
}

// Directories and unique destinations are resolved on the caller thread.
pub fn write(jobs: &[(PathBuf, Source<'_>, bool)]) -> Result<usize> {
    jobs.par_iter()
        .map(|(path, source, exists)| {
            let bytes = match source {
                Source::Text(text) => Cow::Borrowed(text.as_bytes()),
                Source::File(src) => {
                    Cow::Owned(fs::read(src).with_context(|| format!("reading {src:?}"))?)
                }
            };
            if *exists {
                if fs::read(path)? == *bytes {
                    return Ok(1);
                }
                // Unlinking instead of truncating protects existing hard links.
                fs::remove_file(path)?;
            }
            fs::File::create_new(path)
                .with_context(|| format!("creating {path:?}"))?
                .write_all(&bytes)?;
            Ok(0)
        })
        .sum()
}

fn check_dest(root: &Path, name: &str, kind: &str, assets_only: bool) -> Result<()> {
    let path = Path::new(name);
    components(path)?;
    let tail = path.strip_prefix(root).context("bad output root")?;
    let mut parts = tail.iter();
    ensure!(
        !name.contains('\\')
            && (assets_only
                || matches!(
                    parts.next().and_then(|s| s.to_str()),
                    Some("assets" | "subpackages" | "remote")
                ))
            && parts.nth(1).is_some_and(|s| s == kind)
            && parts.next().is_some()
            && name
                .split('/')
                .all(|p| !p.is_empty() && !p.ends_with([' ', '.'])),
        "bad output {name}"
    );
    Ok(())
}

// Validate both output modes before opening any files for writing.
pub fn emit(root: &Path, batch: &Output, assets_only: bool) -> Result<serde_json::Value> {
    let start = Instant::now();
    let mut dirs = HashSet::new();
    for (name, _) in &batch.json {
        check_dest(root, name, "import", assets_only)?;
        ensure!(name.ends_with(".json"), "unexpected import");
    }
    for (source, dest) in &batch.copies {
        components(Path::new(source))?;
        ensure!(source.starts_with("library/"), "bad source");
        check_dest(root, dest, "native", assets_only)?;
    }
    if let Some(id) = &batch.reuse {
        ensure!(assets_only, "unsupported reuse tree");
        return crate::reuse::merge(root, id, batch);
    }
    let mut jobs = Vec::new();
    let mut seen = HashSet::new();
    for (path, source) in batch.entries() {
        ensure!(
            seen.insert(path.to_string_lossy().to_lowercase()),
            "conflicting file {path:?}"
        );
        let parent = path.parent().unwrap();
        if !dirs.contains(parent) {
            let mut current = std::path::PathBuf::new();
            for component in parent.components() {
                current.push(component);
                if dirs.insert(current.clone()) {
                    match fs::create_dir(&current) {
                        Ok(()) => {}
                        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => plain(&current)?,
                        Err(e) => return Err(e.into()),
                    }
                }
            }
        }
        jobs.push((path.to_owned(), source, false));
    }
    write(&jobs[..batch.json.len()])?;
    let json_ms = start.elapsed().as_millis();
    let copy = Instant::now();
    write(&jobs[batch.json.len()..])?;
    Ok(
        json!({"json":batch.json.len(),"copied":batch.copies.len(),"json_ms":json_ms,"copy_ms":copy.elapsed().as_millis()}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn protects_other_trees() {
        let root = crate::target("bench", false).unwrap();
        for bad in [
            "build/bench/data/assets/../../outside.json",
            "build/bench/data/assets/b/import/../main.js",
            "build/bench/data/assets/b/import/a/a.json:alt",
            "build/bench/data/assets/b/import/a/.. /a.json",
            "build/bench/data/assets/b/import/..\\outside",
            "build/bench/data/assets/b/native/11/a.json",
            "build/other/data/assets/b/import/11/a.json",
            "D:/build/bench/data/assets/b/import/11/a.json",
        ] {
            assert!(check_dest(&root, bad, "import", true).is_err(), "{bad}");
        }
        assert!(
            check_dest(
                &root,
                "build/bench/data/assets/b/import/ff/file.json",
                "import",
                true
            )
            .is_ok()
        );
    }

    #[test]
    fn flat_assets_do_not_capture_siblings_or_native_projects() {
        let root = crate::target("game", true).unwrap();
        assert!(
            check_dest(
                &root,
                "build/game/assets/main/import/aa/file.json",
                "import",
                true
            )
            .is_ok()
        );
        for tree in ["data/assets", "remote", "subpackages", "assets/..", "src"] {
            let file = format!("build/game/{tree}/main/import/aa/file.json");
            assert!(check_dest(&root, &file, "import", true).is_err(), "{file}");
        }
    }

    #[test]
    fn classic_outputs_are_limited_to_resource_subtrees() {
        let root = crate::classic_dir("old").unwrap();
        for name in [
            "build/old/other/b/import/99/x.json",
            "build/old/remote/b/native/99/x.json",
            "build/old/assets/b/import/../x.json",
            "build/old/data/assets/b/import/99/x.json",
            "build/old/settings.json",
            "build/other/assets/b/import/99/x.json",
        ] {
            assert!(check_dest(&root, name, "import", false).is_err(), "{name}");
        }
        for parent in ["assets", "remote", "subpackages"] {
            let two = crate::classic_dir("data/assets").unwrap();
            assert!(
                check_dest(
                    &two,
                    &format!("build/data/assets/{parent}/b/import/99/x.json"),
                    "import",
                    false
                )
                .is_ok()
            );
            assert!(
                check_dest(
                    &two,
                    "build/data/assets/b/import/99/x.json",
                    "import",
                    false
                )
                .is_err()
            );
            assert!(
                check_dest(&two, "build/old/assets/b/import/99/x.json", "import", false).is_err()
            );
            assert!(
                check_dest(
                    &root,
                    &format!("build/old/{parent}/b/import/99/x.json"),
                    "import",
                    false
                )
                .is_ok()
            );
        }
    }
}
