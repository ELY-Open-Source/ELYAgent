fn main() {
    let out = format!("{}/../../../../../.tmp/exp9/out", std::env::var("CARGO_MANIFEST_DIR").unwrap());
    match std::env::var("CARGO_CFG_TARGET_OS").unwrap().as_str() {
        "ios" => {
            println!("cargo:rustc-link-search=native={out}/ios-sim");
            println!("cargo:rustc-link-lib=static=tailscale");
            println!("cargo:rustc-link-lib=framework=CoreFoundation");
            println!("cargo:rustc-link-lib=framework=Security");
            println!("cargo:rustc-link-lib=resolv");
        }
        "android" => {
            let abi = match std::env::var("CARGO_CFG_TARGET_ARCH").unwrap().as_str() {
                "aarch64" => "arm64-v8a",
                "arm" => "armeabi-v7a",
                "x86_64" => "x86_64",
                other => panic!("no libtailscale build for android {other}"),
            };
            println!("cargo:rustc-link-search=native={out}/aar/jni/{abi}");
            println!("cargo:rustc-link-lib=dylib=tailscale");
        }
        _ => {}
    }
}
