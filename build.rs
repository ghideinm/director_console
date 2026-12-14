use std::env;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

fn main() {
    let manifest_dir = PathBuf::from(env::var("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR"));
    let web_dir = manifest_dir.join("web");
    let dist_dir = web_dir.join("dist");
    let app_js = dist_dir.join("app.js");
    let modules_dir = dist_dir.join("modules");

    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-changed=web/index.html");
    println!("cargo:rerun-if-changed=web/style.css");
    println!("cargo:rerun-if-changed=web/dist");
    println!("cargo:rerun-if-changed=web/dist/app.js");
    println!("cargo:rerun-if-changed=web/dist/modules");

    let out_dir = PathBuf::from(env::var("OUT_DIR").expect("OUT_DIR"));
    let generated = out_dir.join("embedded_web.rs");

    let ready = app_js.is_file() && modules_dir.is_dir();
    if !ready {
        if env::var("PROFILE").as_deref() == Ok("release") {
            panic!(
                "Web assets are missing (expected web/dist/app.js and web/dist/modules). \
                 Run `pnpm run build:web` before building a release binary."
            );
        }
        let mut out = fs::File::create(&generated).expect("create embedded_web.rs");
        writeln!(out, "pub const HAS_EMBEDDED_WEB: bool = false;").unwrap();
        writeln!(
            out,
            "pub fn embedded_asset(_path: &str) -> Option<(&'static str, &'static [u8])> {{ None }}"
        )
        .unwrap();
        return;
    }

    let mut entries: Vec<(String, String, &'static str)> = vec![
        (
            "/".to_owned(),
            "web/index.html".to_owned(),
            "text/html; charset=utf-8",
        ),
        (
            "/style.css".to_owned(),
            "web/style.css".to_owned(),
            "text/css; charset=utf-8",
        ),
        (
            "/app.js".to_owned(),
            "web/dist/app.js".to_owned(),
            "text/javascript; charset=utf-8",
        ),
    ];

    let mut module_files = Vec::new();
    collect_js_files(&modules_dir, &modules_dir, &mut module_files);
    module_files.sort();
    for rel in module_files {
        let cargo_rel = format!("web/dist/modules/{rel}");
        println!("cargo:rerun-if-changed={cargo_rel}");
        entries.push((
            format!("/modules/{rel}"),
            cargo_rel,
            "text/javascript; charset=utf-8",
        ));
    }

    let mut out = fs::File::create(&generated).expect("create embedded_web.rs");
    writeln!(out, "pub const HAS_EMBEDDED_WEB: bool = true;").unwrap();
    writeln!(
        out,
        "pub fn embedded_asset(path: &str) -> Option<(&'static str, &'static [u8])> {{"
    )
    .unwrap();
    writeln!(out, "    match path {{").unwrap();
    for (route, rel, mime) in entries {
        writeln!(
            out,
            "        {route:?} => Some(({mime:?}, include_bytes!(concat!(env!(\"CARGO_MANIFEST_DIR\"), \"/{rel}\")))),"
        )
        .unwrap();
    }
    writeln!(out, "        _ => None,").unwrap();
    writeln!(out, "    }}").unwrap();
    writeln!(out, "}}").unwrap();
}

fn collect_js_files(root: &Path, dir: &Path, out: &mut Vec<String>) {
    let entries = fs::read_dir(dir).expect("read web/dist/modules");
    for entry in entries {
        let entry = entry.expect("dir entry");
        let path = entry.path();
        if path.is_dir() {
            println!("cargo:rerun-if-changed={}", path.display());
            collect_js_files(root, &path, out);
        } else if path.extension().and_then(|ext| ext.to_str()) == Some("js") {
            let rel = path
                .strip_prefix(root)
                .expect("relative module path")
                .components()
                .map(|c| c.as_os_str().to_string_lossy())
                .collect::<Vec<_>>()
                .join("/");
            out.push(rel);
        }
    }
}
