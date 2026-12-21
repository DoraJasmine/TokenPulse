fn main() {
    #[cfg(target_os = "windows")]
    {
        let mut res = tauri_winres::WindowsResource::new();
        res.set_icon("../../src-tauri/icons/icon.ico");
        res.set("ProductName", "TokenPulse");
        res.set("FileDescription", "TokenPulse CLI & Local Web Server");
        res.set("CompanyName", "DoraJasmine");
        res.set("OriginalFilename", "tokenpulse-cli.exe");
        res.set("InternalName", "tokenpulse-cli");
        res.set("LegalCopyright", "Copyright (c) DoraJasmine");
        if let Err(err) = res.compile() {
            println!("cargo:warning=failed to embed Windows resources for tokenpulse-cli: {err}");
        }
    }
}
