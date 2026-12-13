use std::path::PathBuf;

fn main() {
    let manifest_dir = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap());
    let prebuilt = manifest_dir.join("prebuilt");
    println!("cargo:rerun-if-changed=build.rs");
    match std::env::var("CARGO_CFG_TARGET_OS").unwrap_or_default().as_str() {
        "ios" => {
            let is_sim = std::env::var("CARGO_CFG_TARGET_ABI").unwrap_or_default() == "sim";
            let sub = if is_sim { "ios-sim" } else { "ios" };
            let dir = prebuilt.join(sub);
            let lib = dir.join("libtailscale.a");
            println!("cargo:rerun-if-changed={}", lib.display());
            assert!(
                lib.is_file(),
                "missing {}: run `bash scripts/build-libtailscale.sh {sub}` first",
                lib.display()
            );
            println!("cargo:rustc-link-search=native={}", dir.display());
            println!("cargo:rustc-link-lib=static=tailscale");
            println!("cargo:rustc-link-lib=framework=CoreFoundation");
            println!("cargo:rustc-link-lib=framework=Security");
            println!("cargo:rustc-link-lib=resolv");
        }
        "android" => {
            let abi = match std::env::var("CARGO_CFG_TARGET_ARCH").unwrap_or_default().as_str() {
                "aarch64" => "arm64-v8a",
                "arm" => "armeabi-v7a",
                "x86_64" => "x86_64",
                other => panic!("unsupported android arch for libtailscale: {other}"),
            };
            let dir = prebuilt.join("android").join("jni").join(abi);
            let lib = dir.join("libtailscale.so");
            println!("cargo:rerun-if-changed={}", lib.display());
            assert!(
                lib.is_file(),
                "missing {}: run `bash scripts/build-libtailscale.sh android` first",
                lib.display()
            );
            println!("cargo:rustc-link-search=native={}", dir.display());
            println!("cargo:rustc-link-lib=dylib=tailscale");
        }
        _ => {}
    }
}
