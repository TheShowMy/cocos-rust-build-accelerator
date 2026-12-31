mod classic;
mod files;
mod graph;
mod reuse;

use anyhow::{Context, Result, bail, ensure};
use std::{
    env,
    io::{self, Read},
    path::PathBuf,
};

fn validate_name(name: &str) -> Result<()> {
    ensure!(
        !name.is_empty()
            && name.len() <= 80
            && name
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_'),
        "invalid output name"
    );
    Ok(())
}

fn classic_dir(name: &str) -> Result<PathBuf> {
    // 3.5.2 channels can set both project://build/<channel>/ and outputName.
    if let Some((channel, task)) = name.split_once('/') {
        validate_name(channel)?;
        validate_name(task)?;
    } else {
        validate_name(name)?;
    }
    Ok(PathBuf::from("build").join(name))
}

fn target(name: &str, flat: bool) -> Result<PathBuf> {
    validate_name(name)?;
    Ok(PathBuf::from("build")
        .join(name)
        .join(if flat { "assets" } else { "data/assets" }))
}

fn main() -> Result<()> {
    let mut args = env::args().skip(1);
    let project = PathBuf::from(args.next().context("missing Creator project")?);
    let root = env::current_dir()?.canonicalize()?;
    ensure!(
        project.is_absolute() && project.canonicalize()? == root,
        "worker must run in the active Creator project"
    );
    let package: serde_json::Value =
        serde_json::from_slice(&std::fs::read(root.join("package.json"))?)?;
    let version = package["creator"]["version"].as_str().unwrap_or_default();
    ensure!(
        matches!(version, "3.5.2" | "3.8.8") && root.join("assets").is_dir(),
        "unsupported Creator project"
    );
    let exe = env::current_exe()?.canonicalize()?;
    let binary = format!("resources{}", env::consts::EXE_SUFFIX);
    ensure!(
        exe == root.join("extensions/rust-build-accelerator").join(binary),
        "worker must be in the active project"
    );
    files::plain(&root.join("temp"))?;
    let mut input = Vec::new();
    io::stdin().read_to_end(&mut input)?;
    let action = args.next();
    if matches!(
        action.as_deref(),
        Some("read" | "emit" | "emit-flat" | "suffix" | "classic" | "digests" | "sweep")
    ) {
        let cpus = std::thread::available_parallelism().map_or(1, usize::from);
        let limit = env::var("RAYON_NUM_THREADS")
            .ok()
            .and_then(|s| s.parse().ok())
            .unwrap_or(8usize);
        rayon::ThreadPoolBuilder::new()
            .num_threads(cpus.min(limit.clamp(1, 16)))
            .build_global()?;
    }
    match action.as_deref() {
        Some("check") => println!("rust-build-{} {version}", env!("PLUGIN_VERSION")),
        Some("stage-classic") => {
            let dir = classic_dir(&args.next().unwrap_or_default())?;
            println!(
                "{}",
                classic::stage_versioned(&dir, &args.next().unwrap_or_default())?
            );
        }
        Some("sweep") => {
            println!(
                "{}",
                classic::sweep(&serde_json::from_slice::<String>(&input)?)?
            );
        }
        Some("suffix") => {
            let name = args.next().unwrap_or_default();
            let dir = classic_dir(&name)?;
            let bundles = serde_json::from_slice::<Vec<(String, String)>>(&input)?;
            serde_json::to_writer(io::stdout().lock(), &classic::suffix(&dir, &bundles)?)?;
        }
        Some("classic") => {
            let dir = classic_dir(&args.next().unwrap_or_default())?;
            println!(
                "{}",
                files::emit(&dir, &serde_json::from_slice(&input)?, false)?
            );
        }
        Some("digests") => {
            let paths = serde_json::from_slice::<Vec<String>>(&input)?;
            serde_json::to_writer(io::stdout().lock(), &files::digests(&paths)?)?;
        }
        Some("read") => files::read(&serde_json::from_slice::<Vec<String>>(&input)?)?,
        Some("plan") => {
            let request = serde_json::from_slice(&input)?;
            serde_json::to_writer(io::stdout().lock(), &graph::plan(&request)?)?;
        }
        Some(action @ ("park" | "emit" | "emit-flat")) => {
            let assets = target(&args.next().unwrap_or_default(), action == "emit-flat")?;
            let response = if action == "park" {
                reuse::park(&assets, &serde_json::from_slice::<String>(&input)?)?
            } else {
                files::emit(&assets, &serde_json::from_slice(&input)?, true)?
            };
            println!("{response}");
        }
        _ => bail!("unknown resource task"),
    }
    Ok(())
}

#[test]
fn classic_allows_a_channel_and_a_task() {
    for name in [
        "", ".", "/a", "a/", "a/b/c", "a//b", "a/..", "../b", r"a\b", "a/C:",
    ] {
        assert!(classic_dir(name).is_err(), "{name}");
    }
    assert_eq!(
        classic_dir("test/run_2").unwrap(),
        std::path::Path::new("build/test/run_2")
    );
}

#[test]
fn limits_output_to_one_task() {
    for name in ["", "..", "../app", "a/b", r"a\b", "c:foo", "a. ", "app:bad"] {
        assert!(target(name, false).is_err() && target(name, true).is_err());
    }
    assert_eq!(
        target("game_release", false).unwrap(),
        std::path::Path::new("build/game_release/data/assets")
    );
    assert_eq!(
        target("web-mobile", true).unwrap(),
        std::path::Path::new("build/web-mobile/assets")
    );
}
