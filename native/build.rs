fn main() {
    println!("cargo:rerun-if-changed=../package.json");
    let manifest: serde_json::Value =
        serde_json::from_str(include_str!("../package.json")).expect("invalid package.json");
    let version = manifest["version"].as_str().expect("missing plugin version");
    println!("cargo:rustc-env=PLUGIN_VERSION={version}");
    napi_build::setup();
}
