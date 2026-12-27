#[cfg(windows)]
fn ensure_default_icon() {
    use std::fs;
    use std::path::Path;

    // Ensure icons dir exists and create minimal icon.ico if missing (required for Windows)
    let icons_dir = Path::new("icons");
    let ico_path = icons_dir.join("icon.ico");
    if !ico_path.exists() {
        let _ = fs::create_dir_all(icons_dir);
        let mut icon_dir = ico::IconDir::new(ico::ResourceType::Icon);
        let image = ico::IconImage::from_rgba_data(32, 32, {
            let mut v = vec![0u8; 32 * 32 * 4];
            for i in (0..v.len()).step_by(4) {
                v[i] = 0x4a;     // R
                v[i + 1] = 0x9c; // G
                v[i + 2] = 0x5c; // B
                v[i + 3] = 255;  // A
            }
            v
        });
        if let Ok(entry) = ico::IconDirEntry::encode(&image) {
            icon_dir.add_entry(entry);
        }
        if let Ok(f) = fs::File::create(&ico_path) {
            let _ = icon_dir.write(f);
        }
    }
}

#[cfg(not(windows))]
fn ensure_default_icon() {}

fn main() {
    ensure_default_icon();
    // The exe's CompanyName. Not set as bundle.publisher in tauri.conf.json: the installer keys the
    // previous install's location on that name (Software\co\LilyPad), so changing it there would
    // break upgrades. The Installed apps entry gets the same name in windows/installer-hooks.nsh.
    if std::env::var_os("TAURI_CONFIG").is_none() {
        std::env::set_var("TAURI_CONFIG", r#"{"bundle":{"publisher":"FrogLog"}}"#);
    }
    tauri_build::build()
}
