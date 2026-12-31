// Creator 3.5.2 gives import and native resources a five-character content suffix.
// It handles bundle scripts, archive versions and platform files separately.
use crate::{files::plain, reuse::walk};
use anyhow::{Result, ensure};
use md5::{Digest, Md5};
use rayon::prelude::*;
use serde_json::{Value, json};
use std::{
    collections::HashSet,
    fs,
    path::{Path, PathBuf},
};

fn asset_id(id: &str) -> bool {
    let (base, sub) = id.split_once('@').unwrap_or((id, ""));
    let valid = match base.len() {
        9 => base.bytes().all(|b| b.is_ascii_hexdigit()),
        36 => base.bytes().enumerate().all(|(i, b)| match i {
            8 | 13 | 18 | 23 => b == b'-',
            _ => b.is_ascii_hexdigit(),
        }),
        _ => false,
    };
    valid && (!id.contains('@') || sub.len() == 5 && sub.bytes().all(|c| c.is_ascii_hexdigit()))
}

fn file_info(path: &Path, kind: &str) -> Option<(String, bool)> {
    let parts: Vec<_> = path.to_str()?.split(['/', '\\']).collect();
    let (dir, id, font) = match parts.as_slice() {
        [dir, file] => {
            let (id, ext) = file.rsplit_once('.')?;
            if ext.is_empty() || !ext.bytes().all(|x| x.is_ascii_alphanumeric()) {
                return None;
            }
            (*dir, id, false)
        }
        [dir, id, file] if kind == "native" && file.to_lowercase().ends_with(".ttf") => {
            (*dir, *id, true)
        }
        _ => return None,
    };
    (asset_id(id) && dir == &id[..2]).then(|| (id.to_owned(), font))
}

fn bundle(dir: &Path, parent: &str, id: &str) -> Result<PathBuf> {
    ensure!(
        matches!(parent, "assets" | "subpackages" | "remote")
            && !id.is_empty()
            && id
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_')),
        "bad bundle"
    );
    let path = dir.join(parent).join(id);
    for p in path
        .ancestors()
        .skip(1)
        .filter(|p| !p.as_os_str().is_empty())
    {
        plain(p)?;
    }
    plain(&path)?;
    Ok(path)
}

fn versioned(path: &Path, kind: &str) -> bool {
    let Some(text) = path.to_str() else {
        return false;
    };
    let parts: Vec<_> = text.split(['/', '\\']).collect();
    let (prefix, filename, font) = match parts.as_slice() {
        [prefix, file] => (*prefix, *file, false),
        [prefix, file, ttf] if kind == "native" && ttf.to_lowercase().ends_with(".ttf") => {
            (*prefix, *file, true)
        }
        _ => return false,
    };
    let mut stem = filename.split('.');
    let id = stem.next().unwrap_or("");
    let hash = stem.next().unwrap_or("");
    let ext = stem.next();
    asset_id(id)
        && prefix == &id[..2]
        && hash.len() == 5
        && hash.bytes().all(|b| b.is_ascii_hexdigit())
        && (if font {
            ext.is_none()
        } else {
            ext.is_some_and(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_alphanumeric()))
        })
        && stem.next().is_none()
}

fn scratch(token: &str) -> Result<PathBuf> {
    ensure!(
        token.len() == 32 && token.bytes().all(|c| c.is_ascii_hexdigit()),
        "invalid cleanup id"
    );
    plain(Path::new("temp"))?;
    Ok(Path::new("temp").join(format!("rust-clean-{token}")))
}

// Only invoked from Creator's own emptyDirSync for this exact output. Leave
// scripts, settings, unknown layouts and the output root to the original call.
pub fn stage_versioned(output: &Path, token: &str) -> Result<usize> {
    if !output.try_exists()? {
        return Ok(0);
    }
    for p in output.ancestors().filter(|p| !p.as_os_str().is_empty()) {
        plain(p)?;
    }
    ensure!(
        output.canonicalize()? == std::env::current_dir()?.canonicalize()?.join(output),
        "unexpected build path"
    );
    let dest = scratch(token)?;
    let mut count = 0;
    let mut roots = Vec::new();
    for parent in ["assets", "remote", "subpackages"] {
        let base = output.join(parent);
        if !base.try_exists()? {
            continue;
        }
        plain(&base)?;
        for e in fs::read_dir(base)? {
            let e = e?;
            if !e.file_type()?.is_dir() {
                continue;
            }
            let dir = bundle(output, parent, &e.file_name().to_string_lossy())?;
            for kind in ["import", "native"] {
                let root = dir.join(kind);
                if !root.try_exists()? {
                    continue;
                }
                let mut found = Vec::new();
                walk(&root, &mut found, &mut Vec::new())?;
                if found
                    .iter()
                    .any(|f| !versioned(f.strip_prefix(&root).unwrap(), kind))
                {
                    return Ok(0);
                }
                if !found.is_empty() {
                    roots.push(root);
                    count += found.len();
                }
            }
        }
    }
    if count > 0 {
        fs::create_dir(&dest)?;
        for (i, root) in roots.iter().enumerate() {
            fs::rename(
                root,
                dest.join(format!(
                    "{}-{i}",
                    root.file_name().unwrap().to_string_lossy()
                )),
            )?;
        }
    }
    Ok(count)
}

pub fn sweep(token: &str) -> Result<usize> {
    let root = scratch(token)?;
    plain(&root)?;
    ensure!(
        root.canonicalize()? == std::env::current_dir()?.canonicalize()?.join(&root),
        "unexpected cleanup path"
    );
    let mut files = Vec::new();
    let mut dirs = Vec::new();
    for entry in fs::read_dir(&root)? {
        let dir = entry?.path();
        let name = dir.file_name().unwrap().to_string_lossy();
        let (kind, num) = name.split_once('-').unwrap_or_default();
        ensure!(
            matches!(kind, "import" | "native") && num.parse::<usize>().is_ok(),
            "invalid cleanup folder"
        );
        let first = files.len();
        walk(&dir, &mut files, &mut dirs)?;
        ensure!(
            files[first..]
                .iter()
                .all(|f| versioned(f.strip_prefix(&dir).unwrap(), kind)),
            "unexpected cleanup entry"
        );
        dirs.push(dir);
    }
    files.par_iter().try_for_each(fs::remove_file)?;
    for dir in dirs {
        fs::remove_dir(dir)?;
    }
    fs::remove_dir(root)?;
    Ok(files.len())
}

pub fn suffix(output: &Path, bundles: &[(String, String)]) -> Result<Value> {
    let mut seen = HashSet::new();
    let mut work = std::collections::BTreeMap::new();
    for (i, (parent, id)) in bundles.iter().enumerate() {
        if !seen.insert((parent, id.to_lowercase())) {
            return Ok(Value::Null);
        }
        let dir = bundle(output, parent, id)?;
        for kind in ["import", "native"] {
            let root = dir.join(kind);
            if !root.try_exists()? {
                continue;
            }
            let mut files = Vec::new();
            walk(&root, &mut files, &mut Vec::new())?;
            for file in files {
                let Some((uuid, font)) = file_info(file.strip_prefix(&root)?, kind) else {
                    return Ok(Value::Null);
                };
                let group = work.entry((i, kind, uuid)).or_insert_with(Vec::new);
                group.push((file, font));
                if group.len() > 1 && (font || group[0].1) {
                    return Ok(Value::Null);
                }
            }
        }
    }
    let rows = work
        .into_par_iter()
        .map(|((i, kind, uuid), mut group)| -> Result<_> {
            // In WeChat a single UUID can have both .bin and .json. Hash the
            // sorted byte streams together and assign both files the same suffix.
            group.sort_unstable();
            let mut md5 = Md5::new();
            for (file, _) in &group {
                md5.update(fs::read(file)?);
            }
            let digest = format!("{:x}", md5.finalize());
            let hash = &digest[..5];
            for (file, font) in &group {
                let (from, to) = if *font {
                    let dir = file.parent().unwrap();
                    (dir, dir.with_file_name(format!("{uuid}.{hash}")))
                } else {
                    (
                        file.as_path(),
                        file.with_extension(format!(
                            "{hash}.{}",
                            file.extension().unwrap().to_string_lossy()
                        )),
                    )
                };
                ensure!(!to.try_exists()?, "suffix destination exists {to:?}");
                fs::rename(from, to)?;
            }
            // Fonts live under a UUID directory. Creator enumerates these after
            // ordinary native files. JSON key order affects the bundle version.
            let section = if group[0].1 { "fonts" } else { kind };
            Ok((i, section, uuid, hash.to_owned()))
        })
        .collect::<Result<Vec<_>>>()?;
    let mut versions = vec![json!({"import":{},"native":{}}); bundles.len()];
    for (i, kind, id, hash) in rows {
        versions[i][kind][id.as_str()] = Value::String(hash);
    }
    Ok(Value::Array(versions))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn simple_assets_and_fonts_only() {
        let id = "7b000000-0000-4000-8000-000000000001";
        let file = format!("7b/{id}/name.ttf");
        assert!(versioned(
            Path::new("02/021ed88d2@6c48a.57a33.json"),
            "import"
        ));
        assert!(versioned(
            Path::new(&format!("7b/{id}.db259/file.ttf")),
            "native"
        ));
        for f in [
            "02/021ed88d2.json",
            "02/021ed88d2.ABCDE.test.sub",
            "xx/main.56789.js",
            "02/021ed88d2.12345/",
            "02/021ed88d2.0.txt",
            "02/02-------.ff332.json",
            "02/02ff6b3caa41740ffaeac8854ec358fe0c0c.fffff.png",
        ] {
            assert!(!versioned(Path::new(f), "native"));
        }
        assert_eq!(
            file_info(Path::new(&file), "native"),
            Some((id.into(), true))
        );
        assert_eq!(
            file_info(Path::new("02/021ed88d2@6c48a.json"), "import"),
            Some(("021ed88d2@6c48a".into(), false))
        );
        for f in [
            "ab/021ed88d2.json",
            "02/021ed88d2.412de.json",
            "02/021ed88d2@.json",
            "02/021ed88d2/n.txt",
            "ab/abc.json",
            "02/../021ed88d2.json",
        ] {
            assert_eq!(file_info(Path::new(f), "import"), None);
        }
        for (parent, id) in [
            ("remote", ".."),
            ("../other", "foo"),
            ("assets", "../nested"),
            ("assets", "C:"),
        ] {
            assert!(bundle(Path::new("build/test"), parent, id).is_err());
        }
    }
}
