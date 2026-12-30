fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") {
        let mut resources = winres::WindowsResource::new();
        resources.set_manifest_file("tray.manifest");
        resources
            .compile()
            .expect("failed to embed Windows application manifest");
    }
}
