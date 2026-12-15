use std::env;
use std::path::PathBuf;
use std::process::Command;

fn main() {
    println!("cargo:rerun-if-changed=assets/navi-proxy.ico");
    println!("cargo:rerun-if-changed=assets/navi-proxy.rc");

    if env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("windows") {
        return;
    }

    let out_dir = PathBuf::from(env::var("OUT_DIR").unwrap());
    let res_path = out_dir.join("navi-proxy.res");

    // Try llvm-rc (Linux cross-compile via cargo-xwin) or rc.exe (native Windows MSVC)
    let rc_candidates = ["llvm-rc", "llvm-rc-18", "rc.exe", "rc"];
    for rc in rc_candidates {
        let status = Command::new(rc)
            .args(["/FO", &res_path.to_string_lossy(), "assets/navi-proxy.rc"])
            .status();
        if let Ok(st) = status {
            if st.success() && res_path.exists() {
                println!("cargo:rustc-link-arg-bins={}", res_path.display());
                return;
            }
        }
    }
    println!("cargo:warning=Could not run llvm-rc/rc.exe; building without embedded .exe icon");
}
