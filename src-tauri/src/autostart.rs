//! Cross-platform autostart registration for the desktop binary.

#[cfg(not(target_os = "windows"))]
use std::path::PathBuf;

#[cfg(target_os = "windows")]
const RUN_KEY: &str = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run";
#[cfg(target_os = "windows")]
const VALUE_NAME: &str = "TokenPulse";

#[must_use]
pub fn is_enabled() -> bool {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        std::process::Command::new("reg")
            .args(["query", RUN_KEY, "/v", VALUE_NAME])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .is_ok_and(|out| out.status.success())
    }
    #[cfg(target_os = "macos")]
    {
        macos_plist_path().is_some_and(|p| p.is_file())
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        linux_desktop_path().is_some_and(|p| p.is_file())
    }
}

pub fn set_enabled(enable: bool) -> std::io::Result<()> {
    let exe = std::env::current_exe()?;
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let status = if enable {
            let quoted = format!("\"{}\"", exe.display());
            std::process::Command::new("reg")
                .args([
                    "add", RUN_KEY, "/v", VALUE_NAME, "/t", "REG_SZ", "/d", &quoted, "/f",
                ])
                .creation_flags(CREATE_NO_WINDOW)
                .status()?
        } else {
            std::process::Command::new("reg")
                .args(["delete", RUN_KEY, "/v", VALUE_NAME, "/f"])
                .creation_flags(CREATE_NO_WINDOW)
                .status()?
        };
        if !status.success() && enable {
            return Err(std::io::Error::other("reg add failed"));
        }
        Ok(())
    }
    #[cfg(target_os = "macos")]
    {
        let Some(plist) = macos_plist_path() else {
            return Err(std::io::Error::other("home directory unavailable"));
        };
        if enable {
            if let Some(parent) = plist.parent() {
                std::fs::create_dir_all(parent)?;
            }
            let escaped = exe
                .display()
                .to_string()
                .replace('&', "&amp;")
                .replace('<', "&lt;")
                .replace('>', "&gt;");
            let body = format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n<plist version=\"1.0\"><dict><key>Label</key><string>io.tokenpulse.app</string><key>ProgramArguments</key><array><string>{escaped}</string></array><key>RunAtLoad</key><true/></dict></plist>\n"
            );
            std::fs::write(plist, body)?;
        } else if plist.exists() {
            std::fs::remove_file(plist)?;
        }
        Ok(())
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let Some(desktop) = linux_desktop_path() else {
            return Err(std::io::Error::other("home directory unavailable"));
        };
        if enable {
            if let Some(parent) = desktop.parent() {
                std::fs::create_dir_all(parent)?;
            }
            let escaped = exe
                .display()
                .to_string()
                .replace('\\', "\\\\")
                .replace('"', "\\\"")
                .replace('$', "\\$")
                .replace('`', "\\`")
                .replace('%', "%%");
            let body = format!(
                "[Desktop Entry]\nType=Application\nName=TokenPulse\nExec=\"{escaped}\"\nX-GNOME-Autostart-enabled=true\n"
            );
            std::fs::write(desktop, body)?;
        } else if desktop.exists() {
            std::fs::remove_file(desktop)?;
        }
        Ok(())
    }
}

#[cfg(target_os = "macos")]
fn macos_plist_path() -> Option<PathBuf> {
    std::env::var_os("HOME").map(|h| {
        PathBuf::from(h)
            .join("Library")
            .join("LaunchAgents")
            .join("io.tokenpulse.app.plist")
    })
}

#[cfg(all(unix, not(target_os = "macos")))]
fn linux_desktop_path() -> Option<PathBuf> {
    std::env::var_os("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".config")))
        .map(|cfg| cfg.join("autostart").join("tokenpulse.desktop"))
}
