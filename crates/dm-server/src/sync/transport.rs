use std::borrow::Cow;
use std::collections::BTreeSet;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::net::Ipv6Addr;
use std::path::{Path, PathBuf};
use std::process::{ExitStatus, Stdio};
use std::time::{Duration, Instant};

use anyhow::{Context, Result, anyhow, bail, ensure};
use fs2::FileExt;
use quick_xml::NsReader;
use quick_xml::events::Event;
use quick_xml::name::{Namespace, ResolveResult};
use reqwest::header::{CONTENT_TYPE, ETAG, HeaderValue, IF_MATCH, IF_NONE_MATCH};
use reqwest::{Method, RequestBuilder, Response, StatusCode, Url};
use serde::de::{IgnoredAny, MapAccess, Visitor};
use serde::{Deserialize, Deserializer};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;
use tokio_util::sync::CancellationToken;

use crate::app_settings::{SshSyncBackend, SyncSettings, WebDavSyncBackend};
use crate::remote_provision::wrap_posix_sh;

const COLLECTION: &str = "ai-usage-monitor";
const MAX_FILE_BYTES: usize = 32 * 1024 * 1024;
const MAX_LIST_BYTES: usize = 1024 * 1024;
const MAX_FILES: usize = 128;
const MAX_PEER_BYTES: usize = 128 * 1024 * 1024;
const RUN_TIMEOUT: Duration = Duration::from_secs(120);
const DAV_TIMEOUT: Duration = Duration::from_secs(15);
const SSH_TIMEOUT: Duration = Duration::from_secs(30);

pub(super) async fn exchange(
    settings: &SyncSettings,
    filename: &str,
    payload: &[u8],
    device_id: &str,
    cancel: &CancellationToken,
) -> Result<Vec<Vec<u8>>> {
    tokio::select! {
        biased;
        () = cancel.cancelled() => bail!("sync_cancelled"),
        result = tokio::time::timeout(RUN_TIMEOUT, exchange_inner(settings, filename, payload, device_id, cancel)) => {
            result.context("sync transport timed out")?
        }
    }
}

async fn exchange_inner(
    settings: &SyncSettings,
    filename: &str,
    payload: &[u8],
    device_id: &str,
    cancel: &CancellationToken,
) -> Result<Vec<Vec<u8>>> {
    let stem = filename
        .strip_suffix(".json")
        .context("invalid sync filename")?;
    ensure!(
        is_summary_name(filename)
            && stem
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-'),
        "invalid sync filename"
    );
    ensure!(
        payload.len() <= MAX_FILE_BYTES,
        "sync summary exceeds size limit"
    );
    let own = summary_header(payload).context("invalid local sync summary")?;
    ensure!(
        !device_id.is_empty() && own.device_id.as_deref() == Some(device_id),
        "invalid local sync identity"
    );
    match settings.backend.as_str() {
        "local" => {
            let root = local_root(&settings.local.path)?.to_owned();
            let filename = filename.to_owned();
            let device = own.device.into_owned();
            let device_id = device_id.to_owned();
            let payload = payload.to_vec();
            // Dropping the async operation notifies the blocking worker as well.
            let local_cancel = cancel.child_token();
            let _guard = local_cancel.clone().drop_guard();
            tokio::task::spawn_blocking(move || {
                local_exchange(
                    &root,
                    &filename,
                    &payload,
                    &device,
                    &device_id,
                    &local_cancel,
                )
            })
            .await
            .context("joining local sync worker")?
        }
        "webdav" => {
            WebDav::new(&settings.webdav)?
                .exchange(filename, payload, &own.device, device_id)
                .await
        }
        "ssh" => {
            Ssh::new(&settings.ssh)?
                .exchange(filename, payload, &own.device, device_id)
                .await
        }
        _ => bail!("unsupported sync backend"),
    }
}

pub(super) async fn exchange_manifests(
    settings: &SyncSettings,
    filename: &str,
    payload: &[u8],
    cancel: &CancellationToken,
) -> Result<Vec<(String, Vec<u8>)>> {
    tokio::select! {
        biased;
        () = cancel.cancelled() => bail!("sync_cancelled"),
        result = tokio::time::timeout(
            RUN_TIMEOUT,
            exchange_manifests_inner(settings, filename, payload, cancel),
        ) => {
            result.context("manifest sync transport timed out")?
        }
    }
}

async fn exchange_manifests_inner(
    settings: &SyncSettings,
    filename: &str,
    payload: &[u8],
    cancel: &CancellationToken,
) -> Result<Vec<(String, Vec<u8>)>> {
    let stem = filename
        .strip_suffix(".mcp-skills.json")
        .context("invalid manifest filename")?;
    ensure!(
        is_manifest_name(filename)
            && !stem.is_empty()
            && stem
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-'),
        "invalid manifest filename"
    );
    ensure!(
        payload.len() <= 2 * 1024 * 1024,
        "manifest payload exceeds size limit"
    );
    match settings.backend.as_str() {
        "local" => {
            let root = local_root(&settings.local.path)?.to_owned();
            let filename = filename.to_owned();
            let payload = payload.to_vec();
            let local_cancel = cancel.child_token();
            let _guard = local_cancel.clone().drop_guard();
            tokio::task::spawn_blocking(move || {
                local_exchange_manifests(&root, &filename, &payload, &local_cancel)
            })
            .await
            .context("joining local manifest sync worker")?
        }
        "webdav" => {
            WebDav::new(&settings.webdav)?
                .exchange_manifests(filename, payload)
                .await
        }
        "ssh" => {
            Ssh::new(&settings.ssh)?
                .exchange_manifests(filename, payload)
                .await
        }
        _ => bail!("unsupported sync backend"),
    }
}

pub(super) async fn test(settings: &SyncSettings) -> Result<()> {
    tokio::time::timeout(SSH_TIMEOUT, async {
        match settings.backend.as_str() {
            "local" => {
                let root = local_root(&settings.local.path)?.to_owned();
                tokio::task::spawn_blocking(move || local_test(&root))
                    .await
                    .context("joining local sync test")?
            }
            "webdav" => WebDav::new(&settings.webdav)?.test().await,
            "ssh" => Ssh::new(&settings.ssh)?.test().await,
            _ => bail!("unsupported sync backend"),
        }
    })
    .await
    .context("sync connection test timed out")?
}

fn is_summary_name(name: &str) -> bool {
    name.len() <= 255
        && name.len() > ".json".len()
        && Path::new(name).extension().is_some_and(|ext| ext == "json")
        && !name.ends_with(".mcp-skills.json")
        && !name
            .chars()
            .any(|c| c.is_control() || matches!(c, '/' | '\\'))
}

fn is_manifest_name(name: &str) -> bool {
    name.len() <= 255
        && name.len() > ".mcp-skills.json".len()
        && name.ends_with(".mcp-skills.json")
        && !name
            .chars()
            .any(|c| c.is_control() || matches!(c, '/' | '\\'))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SummaryHeader<'a> {
    #[serde(borrow)]
    device: Cow<'a, str>,
    device_id: Option<Cow<'a, str>>,
    #[serde(rename = "days", deserialize_with = "discard_day_map")]
    _days: IgnoredAny,
}

fn discard_day_map<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> std::result::Result<IgnoredAny, D::Error> {
    struct Days;

    impl<'de> Visitor<'de> for Days {
        type Value = IgnoredAny;

        fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            formatter.write_str("a map of daily usage summaries")
        }

        fn visit_map<M: MapAccess<'de>>(
            self,
            mut map: M,
        ) -> std::result::Result<Self::Value, M::Error> {
            while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
            Ok(IgnoredAny)
        }
    }

    deserializer.deserialize_map(Days)
}

fn summary_header(data: &[u8]) -> Option<SummaryHeader<'_>> {
    let header: SummaryHeader<'_> = serde_json::from_slice(data).ok()?;
    (!header.device.trim().is_empty()).then_some(header)
}

enum SummaryFile {
    Missing,
    Invalid,
    Present(Vec<u8>),
}

impl SummaryFile {
    fn check_owner(&self, device_id: &str) -> Result<()> {
        if matches!(self, Self::Missing)
            || matches!(self, Self::Present(bytes) if summary_header(bytes)
                .is_some_and(|header| header.device_id.as_deref() == Some(device_id)))
        {
            return Ok(());
        }
        // Neither an old ID-less file nor an unreadable/corrupt target proves ownership.
        bail!("duplicate_device_name")
    }
}

#[derive(Default)]
struct Peers {
    bytes: usize,
    payloads: Vec<Vec<u8>>,
}

impl Peers {
    fn add(&mut self, file: SummaryFile, device: &str, device_id: &str) -> Result<()> {
        let SummaryFile::Present(bytes) = file else {
            return Ok(());
        };
        let Some(peer) = summary_header(&bytes) else {
            return Ok(());
        };
        if peer.device_id.as_deref() == Some(device_id) {
            return Ok(());
        }
        ensure!(peer.device != device, "duplicate_device_name");
        self.bytes += bytes.len();
        ensure!(
            self.bytes <= MAX_PEER_BYTES,
            "sync peers exceed total size limit"
        );
        self.payloads.push(bytes);
        Ok(())
    }
}

fn local_root(path: &str) -> Result<&Path> {
    let path = Path::new(path.trim());
    ensure!(
        path.is_absolute(),
        "local sync root must be an absolute path"
    );
    Ok(path)
}

fn local_test(root: &Path) -> Result<()> {
    fs::read_dir(root)
        .context("reading local sync root")?
        .next()
        .transpose()?;
    if let Some(dir) = local_collection_metadata(&root.join(COLLECTION))? {
        fs::read_dir(dir)
            .context("listing local sync collection")?
            .next()
            .transpose()?;
    }
    Ok(())
}

fn local_collection_metadata(dir: &Path) -> Result<Option<&Path>> {
    match fs::symlink_metadata(dir) {
        Ok(metadata) => {
            ensure!(
                metadata.is_dir(),
                "local sync collection is not a directory"
            );
            Ok(Some(dir))
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error).context("checking local sync collection"),
    }
}

fn check_cancel(cancel: &CancellationToken) -> Result<()> {
    ensure!(!cancel.is_cancelled(), "sync_cancelled");
    Ok(())
}

fn local_lock(dir: &Path, cancel: &CancellationToken) -> Result<File> {
    // The lock inode must stay in place so every process locks the same file.
    let lock = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(dir.join(".dora-sync.lock"))
        .context("opening local sync lock")?;
    let contended = fs2::lock_contended_error().raw_os_error();
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        check_cancel(cancel)?;
        match FileExt::try_lock_exclusive(&lock) {
            Ok(()) => return Ok(lock),
            Err(error) if error.raw_os_error() == contended => {
                ensure!(Instant::now() < deadline, "device_sync_in_progress");
                std::thread::sleep(Duration::from_millis(50));
            }
            Err(error) => return Err(error).context("locking local sync collection"),
        }
    }
}

fn local_exchange(
    root: &Path,
    filename: &str,
    payload: &[u8],
    device: &str,
    device_id: &str,
    cancel: &CancellationToken,
) -> Result<Vec<Vec<u8>>> {
    check_cancel(cancel)?;
    let dir = root.join(COLLECTION);
    if local_collection_metadata(&dir)?.is_none() {
        match fs::create_dir(&dir) {
            Ok(()) => (),
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
                local_collection_metadata(&dir)?.context("local sync collection disappeared")?;
            }
            Err(error) => return Err(error).context("creating local sync collection"),
        }
    }
    let _lock = local_lock(&dir, cancel)?;
    let target = dir.join(filename);
    let mut count = {
        let existing = local_read(&target)?;
        existing.check_owner(device_id)?;
        usize::from(matches!(existing, SummaryFile::Missing))
    };
    let mut peers = Peers::default();
    for entry in fs::read_dir(&dir).context("listing local sync collection")? {
        check_cancel(cancel)?;
        let entry = entry.context("reading local sync directory entry")?;
        let name = entry.file_name();
        let Some(name) = name.to_str().filter(|name| is_summary_name(name)) else {
            continue;
        };
        count += 1;
        ensure!(
            count <= MAX_FILES,
            "sync collection exceeds file count limit"
        );
        if name != filename {
            peers.add(local_read(&entry.path())?, device, device_id)?;
        }
    }
    check_cancel(cancel)?;
    let mut temp = tempfile::Builder::new()
        .prefix(".dora-sync-")
        .tempfile_in(dir)
        .context("creating local sync temporary file")?;
    temp.write_all(payload)
        .context("writing local sync summary")?;
    temp.as_file()
        .sync_all()
        .context("flushing local sync summary")?;
    check_cancel(cancel)?;
    temp.persist(target)
        .context("replacing local sync summary")?;
    Ok(peers.payloads)
}

fn local_exchange_manifests(
    root: &Path,
    filename: &str,
    payload: &[u8],
    cancel: &CancellationToken,
) -> Result<Vec<(String, Vec<u8>)>> {
    check_cancel(cancel)?;
    let dir = root.join(COLLECTION);
    if local_collection_metadata(&dir)?.is_none() {
        match fs::create_dir(&dir) {
            Ok(()) => (),
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
                local_collection_metadata(&dir)?.context("local sync collection disappeared")?;
            }
            Err(error) => return Err(error).context("creating local sync collection"),
        }
    }
    let _lock = local_lock(&dir, cancel)?;
    let mut peers = Vec::new();
    let mut total_bytes = 0usize;
    let mut count = 0usize;
    for entry in fs::read_dir(&dir).context("listing local sync collection")? {
        check_cancel(cancel)?;
        let entry = entry.context("reading local sync directory entry")?;
        let name = entry.file_name();
        let Some(name) = name.to_str().filter(|name| is_manifest_name(name)) else {
            continue;
        };
        count += 1;
        ensure!(
            count <= MAX_FILES,
            "manifest sync collection exceeds file count limit"
        );
        if name == filename {
            continue;
        }
        if let SummaryFile::Present(bytes) = local_read(&entry.path())? {
            if bytes.len() <= 2 * 1024 * 1024 {
                total_bytes = total_bytes.saturating_add(bytes.len());
                if total_bytes <= MAX_PEER_BYTES {
                    peers.push((name.to_owned(), bytes));
                }
            }
        }
    }
    check_cancel(cancel)?;
    let target = dir.join(filename);
    let mut temp = tempfile::Builder::new()
        .prefix(".dora-manifest-")
        .tempfile_in(dir)
        .context("creating local manifest temporary file")?;
    temp.write_all(payload)
        .context("writing local manifest payload")?;
    temp.as_file()
        .sync_all()
        .context("flushing local manifest payload")?;
    check_cancel(cancel)?;
    temp.persist(target)
        .context("replacing local manifest file")?;
    Ok(peers)
}

fn local_read(path: &Path) -> Result<SummaryFile> {
    let metadata = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(SummaryFile::Missing),
        Err(error) => return Err(error).context("checking local sync summary"),
    };
    if !metadata.is_file() || metadata.len() > MAX_FILE_BYTES as u64 {
        return Ok(SummaryFile::Invalid);
    }
    let file = match File::open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(SummaryFile::Missing),
        Err(error) => return Err(error).context("opening local sync summary"),
    };
    let mut bytes = Vec::new();
    file.take(MAX_FILE_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .context("reading local sync summary")?;
    if bytes.len() > MAX_FILE_BYTES {
        Ok(SummaryFile::Invalid)
    } else {
        Ok(SummaryFile::Present(bytes))
    }
}

struct WebDav<'a> {
    cfg: &'a WebDavSyncBackend,
    client: reqwest::Client,
    root: Url,
    collection: Url,
}

impl<'a> WebDav<'a> {
    fn new(cfg: &'a WebDavSyncBackend) -> Result<Self> {
        let mut root = Url::parse(cfg.url.trim()).map_err(|_| anyhow!("invalid WebDAV URL"))?;
        ensure!(
            matches!(root.scheme(), "http" | "https")
                && root.has_host()
                && root.username().is_empty()
                && root.password().is_none()
                && root.query().is_none()
                && root.fragment().is_none(),
            "WebDAV requires an HTTP(S) root URL without user information, query or fragment"
        );
        root.path_segments_mut()
            .map_err(|()| anyhow!("invalid WebDAV URL"))?
            .pop_if_empty()
            .push("");
        let mut collection = root.clone();
        collection
            .path_segments_mut()
            .map_err(|()| anyhow!("invalid WebDAV URL"))?
            .pop_if_empty()
            .push(COLLECTION)
            .push("");
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(DAV_TIMEOUT)
            .build()
            .map_err(|_| anyhow!("initializing WebDAV client failed"))?;
        Ok(Self {
            cfg,
            client,
            root,
            collection,
        })
    }

    fn request(&self, method: Method, url: Url) -> RequestBuilder {
        let request = self.client.request(method, url);
        if self.cfg.username.is_empty() {
            request
        } else {
            request.basic_auth(&self.cfg.username, Some(&self.cfg.password))
        }
    }

    fn file_url(&self, name: &str) -> Result<Url> {
        let mut url = self.collection.clone();
        url.path_segments_mut()
            .map_err(|()| anyhow!("invalid WebDAV URL"))?
            .pop_if_empty()
            .push(name);
        Ok(url)
    }

    async fn propfind(&self, url: &Url, depth: &'static str) -> Result<Vec<u8>> {
        let response = self.request(Method::from_bytes(b"PROPFIND")?, url.clone())
            .header("Depth", depth)
            .header(CONTENT_TYPE, "application/xml; charset=utf-8")
            .body(r#"<?xml version="1.0"?><propfind xmlns="DAV:"><prop><resourcetype/></prop></propfind>"#)
            .send().await.map_err(|_| anyhow!("WebDAV PROPFIND request failed"))?;
        ensure!(
            matches!(response.status(), StatusCode::OK | StatusCode::MULTI_STATUS),
            "WebDAV PROPFIND failed (HTTP {})",
            response.status().as_u16()
        );
        dav_body(response, MAX_LIST_BYTES)
            .await?
            .context("WebDAV listing exceeds size limit")
    }

    async fn test(&self) -> Result<()> {
        let body = self.propfind(&self.root, "0").await?;
        dav_hrefs(&body, |_| Ok(()))
    }

    async fn exchange_manifests(
        &self,
        filename: &str,
        payload: &[u8],
    ) -> Result<Vec<(String, Vec<u8>)>> {
        let status = self
            .request(Method::from_bytes(b"MKCOL")?, self.collection.clone())
            .send()
            .await
            .map_err(|_| anyhow!("WebDAV MKCOL request failed"))?
            .status();
        ensure!(
            matches!(
                status,
                StatusCode::CREATED | StatusCode::NO_CONTENT | StatusCode::METHOD_NOT_ALLOWED
            ),
            "WebDAV MKCOL failed (HTTP {})",
            status.as_u16()
        );
        let mut files = BTreeSet::new();
        let listing = self.propfind(&self.collection, "1").await?;
        dav_hrefs(&listing, |href| {
            if let Some(name) = dav_child_matching(&self.collection, href, is_manifest_name) {
                files.insert(name);
                ensure!(
                    files.len() <= MAX_FILES,
                    "manifest sync collection exceeds file count limit"
                );
            }
            Ok(())
        })?;
        let mut peers = Vec::new();
        let mut total_bytes = 0usize;
        for name in files {
            if name == filename {
                continue;
            }
            if let SummaryFile::Present(bytes) = self.read(self.file_url(&name)?).await?.0 {
                if bytes.len() <= 2 * 1024 * 1024 {
                    total_bytes = total_bytes.saturating_add(bytes.len());
                    if total_bytes <= MAX_PEER_BYTES {
                        peers.push((name, bytes));
                    }
                }
            }
        }
        let status = self
            .request(Method::PUT, self.file_url(filename)?)
            .header(CONTENT_TYPE, "application/json")
            .body(payload.to_vec())
            .send()
            .await
            .map_err(|_| anyhow!("WebDAV manifest PUT request failed"))?
            .status();
        ensure!(
            matches!(
                status,
                StatusCode::OK | StatusCode::CREATED | StatusCode::NO_CONTENT
            ),
            "WebDAV manifest PUT failed (HTTP {})",
            status.as_u16()
        );
        Ok(peers)
    }

    async fn exchange(
        &self,
        filename: &str,
        payload: &[u8],
        device: &str,
        device_id: &str,
    ) -> Result<Vec<Vec<u8>>> {
        let status = self
            .request(Method::from_bytes(b"MKCOL")?, self.collection.clone())
            .send()
            .await
            .map_err(|_| anyhow!("WebDAV MKCOL request failed"))?
            .status();
        ensure!(
            matches!(
                status,
                StatusCode::CREATED | StatusCode::NO_CONTENT | StatusCode::METHOD_NOT_ALLOWED
            ),
            "WebDAV MKCOL failed (HTTP {})",
            status.as_u16()
        );

        let mut files = BTreeSet::new();
        let listing = self.propfind(&self.collection, "1").await?;
        dav_hrefs(&listing, |href| {
            if let Some(name) = dav_child(&self.collection, href) {
                files.insert(name);
                ensure!(
                    files.len() <= MAX_FILES,
                    "sync collection exceeds file count limit"
                );
            }
            Ok(())
        })?;
        let url = self.file_url(filename)?;
        let (target, etag) = self.read(url.clone()).await?;
        target.check_owner(device_id)?;
        let creating = matches!(target, SummaryFile::Missing);
        ensure!(
            !creating || files.len() < MAX_FILES,
            "sync collection exceeds file count limit"
        );
        drop(target);
        let mut peers = Peers::default();
        for name in files {
            if name != filename {
                peers.add(self.read(self.file_url(&name)?).await?.0, device, device_id)?;
            }
        }
        let put = self
            .request(Method::PUT, url)
            .header(CONTENT_TYPE, "application/json");
        // Conditional creation prevents two first-time writers from both claiming the name.
        // Conditional replacement prevents overwriting a target changed since ownership was checked.
        let put = if creating {
            put.header(IF_NONE_MATCH, "*")
        } else {
            put.header(
                IF_MATCH,
                etag.context("WebDAV must provide a strong ETag to replace a sync summary")?,
            )
        };
        let status = put
            .body(payload.to_vec())
            .send()
            .await
            .map_err(|_| anyhow!("WebDAV PUT request failed"))?
            .status();
        ensure!(
            status != StatusCode::PRECONDITION_FAILED,
            "duplicate_device_name"
        );
        ensure!(
            matches!(
                status,
                StatusCode::OK | StatusCode::CREATED | StatusCode::NO_CONTENT
            ),
            "WebDAV PUT failed (HTTP {})",
            status.as_u16()
        );
        Ok(peers.payloads)
    }

    async fn read(&self, url: Url) -> Result<(SummaryFile, Option<HeaderValue>)> {
        let response = self
            .request(Method::GET, url)
            .send()
            .await
            .map_err(|_| anyhow!("WebDAV GET request failed"))?;
        if response.status() == StatusCode::NOT_FOUND {
            return Ok((SummaryFile::Missing, None));
        }
        ensure!(
            response.status() == StatusCode::OK,
            "WebDAV GET failed (HTTP {})",
            response.status().as_u16()
        );
        let etag = response
            .headers()
            .get(ETAG)
            .filter(|tag| {
                let value = tag.as_bytes();
                value.len() >= 2
                    && value.first() == Some(&b'"')
                    && value.last() == Some(&b'"')
                    && !value[1..value.len() - 1].contains(&b'"')
            })
            .cloned();
        let body = dav_body(response, MAX_FILE_BYTES).await?;
        Ok((
            body.map_or(SummaryFile::Invalid, SummaryFile::Present),
            etag,
        ))
    }
}

async fn dav_body(mut response: Response, limit: usize) -> Result<Option<Vec<u8>>> {
    if response
        .content_length()
        .is_some_and(|len| len > limit as u64)
    {
        return Ok(None);
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| anyhow!("reading WebDAV response failed"))?
    {
        if chunk.len() > limit - bytes.len() {
            return Ok(None);
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(Some(bytes))
}

fn dav_child(collection: &Url, href: &str) -> Option<String> {
    dav_child_matching(collection, href, is_summary_name)
}

fn dav_child_matching(
    collection: &Url,
    href: &str,
    predicate: impl Fn(&str) -> bool,
) -> Option<String> {
    let href = collection.join(href.trim()).ok()?;
    if href.origin() != collection.origin()
        || href.query().is_some()
        || href.fragment().is_some()
        || !href.username().is_empty()
        || href.password().is_some()
    {
        return None;
    }
    let encoded = href.path().strip_prefix(collection.path())?;
    if encoded.len() > 255 * 3 || encoded.contains('/') {
        return None;
    }
    let name = decode_segment(encoded)?;
    predicate(&name).then_some(name)
}

fn decode_segment(encoded: &str) -> Option<String> {
    let mut bytes = encoded.bytes();
    let mut decoded = Vec::with_capacity(encoded.len());
    while let Some(byte) = bytes.next() {
        decoded.push(if byte == b'%' {
            let hi = char::from(bytes.next()?).to_digit(16)?;
            let lo = char::from(bytes.next()?).to_digit(16)?;
            u8::try_from(hi * 16 + lo).ok()?
        } else {
            byte
        });
    }
    String::from_utf8(decoded).ok()
}

#[expect(
    clippy::too_many_lines,
    reason = "one state machine for bounded WebDAV XML parsing"
)]
fn dav_hrefs(body: &[u8], mut visit: impl FnMut(&str) -> Result<()>) -> Result<()> {
    enum Field {
        Href,
        Status,
    }

    let mut reader = NsReader::from_reader(body);
    let mut depth = 0usize;
    let mut root = false;
    let mut response = false;
    let mut field = None;
    let mut value = String::new();
    loop {
        let (namespace, event) = reader
            .read_resolved_event()
            .map_err(|_| anyhow!("invalid WebDAV multistatus XML"))?;
        let dav = namespace == ResolveResult::Bound(Namespace(b"DAV:"));
        match &event {
            Event::Start(tag) | Event::Empty(tag) => {
                let name = tag.local_name();
                if depth == 0 {
                    ensure!(
                        !root && dav && name.as_ref() == b"multistatus",
                        "invalid WebDAV multistatus root"
                    );
                    root = true;
                } else if depth == 1 {
                    response =
                        dav && name.as_ref() == b"response" && matches!(event, Event::Start(_));
                } else if depth == 2 && response && dav && matches!(event, Event::Start(_)) {
                    field = match name.as_ref() {
                        b"href" => Some(Field::Href),
                        b"status" => Some(Field::Status),
                        _ => None,
                    };
                    value.clear();
                } else if depth == 2
                    && response
                    && dav
                    && matches!(name.as_ref(), b"href" | b"status")
                {
                    bail!("empty WebDAV response field");
                } else {
                    ensure!(field.is_none(), "invalid nested WebDAV response field");
                }
                if matches!(event, Event::Start(_)) {
                    depth += 1;
                }
            }
            Event::Text(text) if field.is_some() => {
                value.push_str(
                    &text
                        .xml10_content()
                        .map_err(|_| anyhow!("invalid WebDAV response text"))?,
                );
            }
            Event::Text(text) if depth == 0 => {
                ensure!(
                    text.iter().all(u8::is_ascii_whitespace),
                    "invalid WebDAV multistatus XML"
                );
            }
            Event::CData(_) | Event::GeneralRef(_) if depth == 0 => {
                bail!("invalid WebDAV multistatus XML");
            }
            Event::CData(text) if field.is_some() => {
                value.push_str(
                    &text
                        .decode()
                        .map_err(|_| anyhow!("invalid WebDAV response text"))?,
                );
            }
            Event::GeneralRef(reference) if field.is_some() => {
                let parsed = reference
                    .resolve_char_ref()
                    .map_err(|_| anyhow!("invalid WebDAV XML reference"))?;
                if let Some(c) = parsed {
                    value.push(c);
                } else {
                    let entity = reference
                        .decode()
                        .map_err(|_| anyhow!("invalid WebDAV XML reference"))?;
                    value.push_str(
                        quick_xml::escape::resolve_predefined_entity(&entity)
                            .context("unsupported WebDAV XML entity")?,
                    );
                }
            }
            Event::End(_) => {
                depth = depth
                    .checked_sub(1)
                    .context("invalid WebDAV multistatus XML")?;
                if depth == 2 {
                    match field.take() {
                        Some(Field::Href) => visit(&value)?,
                        Some(Field::Status) => {
                            let status = value
                                .split_whitespace()
                                .nth(1)
                                .and_then(|code| code.parse::<u16>().ok());
                            ensure!(
                                status.is_some_and(|code| (200..300).contains(&code)),
                                "WebDAV returned a failed multistatus response"
                            );
                        }
                        None => (),
                    }
                }
            }
            Event::DocType(_) => bail!("WebDAV XML must not contain a document type"),
            Event::Eof => {
                ensure!(root && depth == 0, "incomplete WebDAV multistatus XML");
                return Ok(());
            }
            _ => (),
        }
    }
}

// This script runs on a POSIX SSH server. Every configurable value arrives as
// a separately quoted positional argument; none is interpolated into the script.
const SSH_SCRIPT: &str = r#"
set -eu
export LC_ALL=C
mode=$1
base=$2
shift 2
case $mode in
    home) case ${HOME-} in /*) base=$HOME/$base ;; *) exit 1 ;; esac ;;
    absolute) ;;
    *) exit 1 ;;
esac
dir=${base%/}/ai-usage-monitor
case $1 in
    probe)
        # Check an existing ancestor without creating the configured directory.
        while [ ! -e "$dir" ] && [ ! -L "$dir" ]; do
            dir=${dir%/*}
            [ -n "$dir" ] || dir=/
        done
        test -d "$dir" && test -r "$dir" && test -x "$dir" ;;
    list)
        mkdir -p "$dir"
        cd "$dir"
        find . ! -name . -prune -type f -name '*.json' -exec printf '%s\000' {} + ;;
    read)
        cd "$dir"
        name=./$2
        if [ ! -e "$name" ] && [ ! -L "$name" ]; then exit 3; fi
        if [ -L "$name" ] || [ ! -f "$name" ]; then exit 4; fi
        cat "$name" ;;
    write)
        cd "$dir"
        name=./$2
        tmp=$(mktemp .dora-sync.XXXXXXXX)
        trap 'rm -f "$tmp"' 0
        trap 'exit 1' HUP INT TERM
        cat > "$tmp"
        [ "$(wc -c < "$tmp")" -eq "$4" ]
        if [ "$3" = new ]; then
            # link has exact-target semantics, unlike ln on an existing directory.
            if ! link "$tmp" "$name"; then
                if [ -e "$name" ] || [ -L "$name" ]; then exit 5; fi
                exit 1
            fi
        else
            if [ -L "$name" ] || [ ! -f "$name" ]; then exit 5; fi
            # Only replace a target which still contains the file checked by the client.
            [ "$(cksum < "$name")" = "$5" ] || exit 5
            mv -f "$tmp" "$name"
        fi ;;
    *) exit 1 ;;
esac
"#;

struct Ssh<'a> {
    cfg: &'a SshSyncBackend,
    host: &'a str,
    mode: &'static str,
    base: &'a str,
    identity: Option<PathBuf>,
}

enum SshOutput {
    Complete(ExitStatus, Vec<u8>),
    TooLarge,
}

impl<'a> Ssh<'a> {
    fn new(cfg: &'a SshSyncBackend) -> Result<Self> {
        let host = cfg.host.trim();
        let host = host
            .strip_prefix('[')
            .and_then(|host| host.strip_suffix(']'))
            .unwrap_or(host);
        let plain_host = host
            .as_bytes()
            .first()
            .is_some_and(u8::is_ascii_alphanumeric)
            && host
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'));
        ensure!(
            plain_host || host.parse::<Ipv6Addr>().is_ok(),
            "invalid SSH host"
        );
        ensure!(
            cfg.user
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-')),
            "invalid SSH user"
        );
        ensure!(cfg.port != 0, "invalid SSH port");
        let path = cfg.remote_path.trim();
        let path = if path.is_empty() {
            "~/ai-usage-monitor"
        } else {
            path
        };
        ensure!(
            path.len() <= 4096 && !path.chars().any(char::is_control),
            "invalid SSH remote path"
        );
        let (mode, base) = if path == "~" {
            ("home", "")
        } else if let Some(suffix) = path.strip_prefix("~/") {
            ("home", suffix)
        } else if path.starts_with('/') {
            ("absolute", path)
        } else {
            ensure!(
                !path.starts_with('~'),
                "SSH remote path supports only the authenticated user's home"
            );
            ("home", path)
        };
        let identity = ssh_identity(&cfg.identity_file)?;
        Ok(Self {
            cfg,
            host,
            mode,
            base,
            identity,
        })
    }

    async fn test(&self) -> Result<()> {
        self.required(&["probe"], None, 0).await?;
        Ok(())
    }

    async fn exchange_manifests(
        &self,
        filename: &str,
        payload: &[u8],
    ) -> Result<Vec<(String, Vec<u8>)>> {
        let listing = self.required(&["list"], None, MAX_LIST_BYTES).await?;
        ensure!(
            listing.is_empty() || listing.ends_with(&[0]),
            "invalid SSH sync listing"
        );
        let mut files = BTreeSet::new();
        for entry in listing.split(|b| *b == 0).filter(|entry| !entry.is_empty()) {
            let entry = entry
                .strip_prefix(b"./")
                .context("invalid SSH sync listing entry")?;
            let Ok(name) = std::str::from_utf8(entry) else {
                continue;
            };
            if is_manifest_name(name) {
                files.insert(name);
                ensure!(
                    files.len() <= MAX_FILES,
                    "manifest sync collection exceeds file count limit"
                );
            }
        }
        let target = self.read(filename).await?;
        let mut peers = Vec::new();
        let mut total_bytes = 0usize;
        for name in files {
            if name == filename {
                continue;
            }
            if let SummaryFile::Present(bytes) = self.read(name).await? {
                if bytes.len() <= 2 * 1024 * 1024 {
                    total_bytes = total_bytes.saturating_add(bytes.len());
                    if total_bytes <= MAX_PEER_BYTES {
                        peers.push((name.to_owned(), bytes));
                    }
                }
            }
        }
        let size = payload.len().to_string();
        let checksum;
        let args = match target {
            SummaryFile::Present(bytes) => {
                checksum = posix_cksum(&bytes);
                ["write", filename, "replace", &size, &checksum]
            }
            SummaryFile::Missing => ["write", filename, "new", &size, ""],
            SummaryFile::Invalid => bail!("invalid_remote_manifest_target"),
        };
        self.required(&args, Some(payload), 0).await?;
        Ok(peers)
    }

    async fn exchange(
        &self,
        filename: &str,
        payload: &[u8],
        device: &str,
        device_id: &str,
    ) -> Result<Vec<Vec<u8>>> {
        let listing = self.required(&["list"], None, MAX_LIST_BYTES).await?;
        ensure!(
            listing.is_empty() || listing.ends_with(&[0]),
            "invalid SSH sync listing"
        );
        let mut files = BTreeSet::new();
        for entry in listing.split(|b| *b == 0).filter(|entry| !entry.is_empty()) {
            let entry = entry
                .strip_prefix(b"./")
                .context("invalid SSH sync listing entry")?;
            let Ok(name) = std::str::from_utf8(entry) else {
                continue;
            };
            if is_summary_name(name) {
                files.insert(name);
                ensure!(
                    files.len() <= MAX_FILES,
                    "sync collection exceeds file count limit"
                );
            }
        }
        let target = self.read(filename).await?;
        target.check_owner(device_id)?;
        ensure!(
            !matches!(target, SummaryFile::Missing) || files.len() < MAX_FILES,
            "sync collection exceeds file count limit"
        );
        let mut peers = Peers::default();
        for name in files {
            if name != filename {
                peers.add(self.read(name).await?, device, device_id)?;
            }
        }
        let size = payload.len().to_string();
        let checksum;
        let args = match target {
            SummaryFile::Present(bytes) => {
                checksum = posix_cksum(&bytes);
                ["write", filename, "replace", &size, &checksum]
            }
            SummaryFile::Missing => ["write", filename, "new", &size, ""],
            SummaryFile::Invalid => bail!("duplicate_device_name"),
        };
        self.required(&args, Some(payload), 0).await?;
        Ok(peers.payloads)
    }

    async fn read(&self, name: &str) -> Result<SummaryFile> {
        match self.run(&["read", name], None, MAX_FILE_BYTES).await? {
            SshOutput::Complete(status, data) if status.success() => Ok(SummaryFile::Present(data)),
            SshOutput::Complete(status, _) if status.code() == Some(3) => Ok(SummaryFile::Missing),
            SshOutput::Complete(status, _) if status.code() == Some(4) => Ok(SummaryFile::Invalid),
            SshOutput::TooLarge => Ok(SummaryFile::Invalid),
            SshOutput::Complete(status, _) => bail!("SSH summary read failed ({status})"),
        }
    }

    async fn required(
        &self,
        args: &[&str],
        payload: Option<&[u8]>,
        limit: usize,
    ) -> Result<Vec<u8>> {
        match self.run(args, payload, limit).await? {
            SshOutput::Complete(status, output) if status.success() => Ok(output),
            SshOutput::Complete(status, _) if status.code() == Some(5) => {
                bail!("duplicate_device_name")
            }
            SshOutput::Complete(status, _) => bail!("SSH {} failed ({status})", args[0]),
            SshOutput::TooLarge => bail!("SSH {} response exceeds size limit", args[0]),
        }
    }

    async fn run(&self, args: &[&str], payload: Option<&[u8]>, limit: usize) -> Result<SshOutput> {
        let mut inner = String::from("exec sh -c");
        for value in [SSH_SCRIPT, "dora-sync", self.mode, self.base]
            .into_iter()
            .chain(args.iter().copied())
        {
            inner.push(' ');
            quote_shell_arg(&mut inner, value);
        }
        let remote = wrap_posix_sh(&inner);
        let mut command = Command::new("ssh");
        command
            .args([
                "-T",
                "-o",
                "BatchMode=yes",
                "-o",
                "ConnectTimeout=10",
                "-o",
                "StrictHostKeyChecking=accept-new",
                "-p",
            ])
            .arg(self.cfg.port.to_string());
        if !self.cfg.user.is_empty() {
            command.args(["-l", &self.cfg.user]);
        }
        if let Some(identity) = &self.identity {
            let expanded = identity
                .to_str()
                .and_then(|s| s.strip_prefix("~/").or_else(|| s.strip_prefix("~\\")))
                .and_then(|rest| dirs::home_dir().map(|h| h.join(rest)));
            let base = expanded.as_deref().unwrap_or(identity.as_path());
            let resolved = base
                .to_str()
                .and_then(|s| s.strip_suffix(".pub").or_else(|| s.strip_suffix(".PUB")))
                .map(PathBuf::from)
                .filter(|p| p.is_file());
            command
                .args(["-o", "IdentitiesOnly=yes", "-i"])
                .arg(resolved.as_deref().unwrap_or(base));
        }
        command
            .args(["--", self.host, &remote])
            .stdin(if payload.is_some() {
                Stdio::piped()
            } else {
                Stdio::null()
            })
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        #[cfg(windows)]
        command.creation_flags(windows_sys::Win32::System::Threading::CREATE_NO_WINDOW);

        tokio::time::timeout(SSH_TIMEOUT, async {
            let mut child = command.spawn().context("starting system OpenSSH")?;
            let written = if let Some(payload) = payload {
                let mut stdin = child.stdin.take().context("opening SSH input")?;
                stdin.write_all(payload).await
            } else {
                Ok(())
            };
            let mut stdout = child
                .stdout
                .take()
                .context("opening SSH output")?
                .take(limit as u64 + 1);
            let mut bytes = Vec::new();
            stdout
                .read_to_end(&mut bytes)
                .await
                .context("reading SSH output")?;
            if bytes.len() > limit {
                return Ok(SshOutput::TooLarge);
            }
            let status = child.wait().await.context("waiting for OpenSSH")?;
            if status.success() {
                written.context("writing SSH sync summary")?;
            }
            Ok(SshOutput::Complete(status, bytes))
        })
        .await
        .context("SSH operation timed out")?
    }
}

fn ssh_identity(configured: &str) -> Result<Option<PathBuf>> {
    let path = configured.trim();
    if path.is_empty() {
        return Ok(None);
    }
    ensure!(
        !path.chars().any(char::is_control),
        "invalid SSH identity path"
    );
    if path == "~" || path.starts_with("~/") || (cfg!(windows) && path.starts_with("~\\")) {
        let home = dirs::home_dir().context("resolving SSH identity home directory")?;
        return Ok(Some(if path == "~" {
            home
        } else {
            home.join(&path[2..])
        }));
    }
    Ok(Some(PathBuf::from(path)))
}

fn quote_shell_arg(command: &mut String, value: &str) {
    command.push('\'');
    for c in value.chars() {
        if c == '\'' {
            command.push_str("'\\''");
        } else {
            command.push(c);
        }
    }
    command.push('\'');
}

// POSIX cksum includes the length in the CRC and also prints it separately.
// This is a change detector against concurrent writers, not an authentication tag.
fn posix_cksum(bytes: &[u8]) -> String {
    const TABLE: [u32; 256] = {
        let mut table = [0; 256];
        let mut n = 0_u32;
        while n < 256 {
            let mut crc = n << 24;
            let mut bit = 0;
            while bit < 8 {
                crc = (crc << 1)
                    ^ if crc & 0x8000_0000 == 0 {
                        0
                    } else {
                        0x04c1_1db7
                    };
                bit += 1;
            }
            table[n as usize] = crc;
            n += 1;
        }
        table
    };
    let mut crc = 0u32;
    let mut size = bytes.len();
    for byte in bytes.iter().copied() {
        crc = (crc << 8) ^ TABLE[usize::from(crc.to_be_bytes()[0] ^ byte)];
    }
    while size != 0 {
        crc = (crc << 8) ^ TABLE[usize::from(crc.to_le_bytes()[3] ^ size.to_le_bytes()[0])];
        size >>= 8;
    }
    format!("{} {}", !crc, bytes.len())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn local_exchanges_peers_without_overwriting_another_installation() -> Result<()> {
        let root = tempfile::tempdir()?;
        let mut settings = SyncSettings::default();
        settings.local.path = root.path().to_string_lossy().into_owned();
        let cancel = CancellationToken::new();
        let first = br#"{"device":"alpha","deviceId":"first","days":{}}"#;
        let second = br#"{"device":"beta","deviceId":"second","days":{}}"#;
        let collision = br#"{"device":"alpha","deviceId":"second","days":{}}"#;
        test(&settings).await?;
        let collection = root.path().join(COLLECTION);
        assert!(
            !collection.exists(),
            "testing a connection must not create the collection"
        );
        exchange(&settings, "alpha.json", first, "first", &cancel).await?;
        fs::write(collection.join("broken.json"), b"{")?;
        fs::write(
            collection.join("older.json"),
            br#"{"device":"older","days":{}}"#,
        )?;
        let peers = exchange(&settings, "beta.json", second, "second", &cancel).await?;
        assert_eq!(peers.len(), 2);
        assert!(peers.iter().any(|p| p.as_slice() == first));
        assert!(
            peers
                .iter()
                .any(|p| summary_header(p).is_some_and(|header| header.device == "older"))
        );
        let error = exchange(&settings, "alpha.json", collision, "second", &cancel)
            .await
            .unwrap_err();
        assert_eq!(error.to_string(), "duplicate_device_name");
        assert_eq!(fs::read(collection.join("alpha.json"))?.as_slice(), first);
        Ok(())
    }

    #[test]
    fn webdav_uses_only_direct_children_on_the_configured_origin() -> Result<()> {
        let collection = Url::parse("https://sync.example/root/ai-usage-monitor/")?;
        let body = br#"<d:multistatus xmlns:d="DAV:" xmlns:o="urn:other">
            <d:response><d:href>/root/ai-usage-monitor/a%20b&amp;c.json</d:href></d:response>
            <d:response><d:href>https://other.example/root/ai-usage-monitor/other.json</d:href></d:response>
            <d:response><d:href>/root/outside.json</d:href></d:response>
            <d:response><d:href>/root/ai-usage-monitor/sub/nested.json</d:href></d:response>
            <d:response><d:href>/root/ai-usage-monitor/sub%2Fnested.json</d:href></d:response>
            <d:response><o:href>wrong-namespace.json</o:href></d:response>
            <d:response><d:propstat><d:href>wrong-depth.json</d:href></d:propstat></d:response>
        </d:multistatus>"#;
        let mut files = Vec::new();
        dav_hrefs(body, |href| {
            files.extend(dav_child(&collection, href));
            Ok(())
        })?;
        assert_eq!(files, ["a b&c.json"]);
        assert!(dav_hrefs(b"<d:multistatus xmlns:d='DAV:'>", |_| Ok(())).is_err());
        Ok(())
    }

    #[tokio::test]
    async fn webdav_checks_owner_and_writes_with_preconditions() -> Result<()> {
        use std::sync::{Arc, Mutex};

        use axum::Router;
        use axum::body::Bytes;
        use axum::extract::State;
        use axum::http::{HeaderMap, Uri, header};
        use axum::response::{IntoResponse, Response};

        const PEER: &[u8] = br#"{"device":"peer","days":{}}"#;
        const PUT_PATH: &str = "/dav/ai-usage-monitor/local.json";
        const LISTING: &str = r#"<d:multistatus xmlns:d="DAV:"><d:response><d:href>
            /dav/ai-usage-monitor/peer.json
            </d:href></d:response></d:multistatus>"#;

        async fn serve_dav(
            State(stored): State<Arc<Mutex<Vec<u8>>>>,
            method: Method,
            uri: Uri,
            headers: HeaderMap,
            body: Bytes,
        ) -> Response {
            if headers
                .get(header::AUTHORIZATION)
                .is_none_or(|value| value != "Basic dXNlcjpwYXNzd29yZA==")
            {
                return StatusCode::UNAUTHORIZED.into_response();
            }
            match (method.as_str(), uri.path()) {
                ("PROPFIND", "/dav/") if headers.get("Depth").is_some_and(|value| value == "0") => {
                    (StatusCode::MULTI_STATUS, r#"<multistatus xmlns="DAV:"/>"#).into_response()
                }
                ("PROPFIND", "/dav/ai-usage-monitor/")
                    if headers.get("Depth").is_some_and(|value| value == "1") =>
                {
                    (StatusCode::MULTI_STATUS, LISTING).into_response()
                }
                ("MKCOL", "/dav/ai-usage-monitor/") => StatusCode::CREATED.into_response(),
                ("GET", "/dav/ai-usage-monitor/peer.json") => PEER.into_response(),
                ("GET", PUT_PATH) => {
                    let stored = stored.lock().unwrap();
                    if stored.is_empty() {
                        StatusCode::NOT_FOUND.into_response()
                    } else {
                        ([(header::ETAG, "\"v1\"")], stored.clone()).into_response()
                    }
                }
                ("PUT", PUT_PATH) => {
                    let mut stored = stored.lock().unwrap();
                    let matches = if stored.is_empty() {
                        headers
                            .get(header::IF_NONE_MATCH)
                            .is_some_and(|value| value == "*")
                    } else {
                        headers
                            .get(header::IF_MATCH)
                            .is_some_and(|value| value == "\"v1\"")
                    };
                    if !matches {
                        return StatusCode::PRECONDITION_FAILED.into_response();
                    }
                    *stored = body.to_vec();
                    StatusCode::NO_CONTENT.into_response()
                }
                _ => StatusCode::NOT_FOUND.into_response(),
            }
        }

        let stored = Arc::new(Mutex::new(Vec::new()));
        let router = Router::new()
            .fallback(serve_dav)
            .with_state(Arc::clone(&stored));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let config = WebDavSyncBackend {
            url: format!("http://{}/dav", listener.local_addr()?),
            username: "user".to_owned(),
            password: "password".to_owned(),
        };
        let server = tokio::spawn(async move { axum::serve(listener, router).await });
        let mut dav = WebDav::new(&config)?;
        dav.client = reqwest::Client::builder().no_proxy().build()?;
        dav.test().await?;
        let initial = br#"{"device":"local","deviceId":"one","days":{}}"#;
        let updated = br#"{"device":"local","deviceId":"one","generatedAt":2,"days":{}}"#;
        let colliding = br#"{"device":"local","deviceId":"two","days":{}}"#;
        assert_eq!(
            dav.exchange("local.json", initial, "local", "one").await?,
            vec![PEER.to_vec()]
        );
        dav.exchange("local.json", updated, "local", "one").await?;
        let error = dav
            .exchange("local.json", colliding, "local", "two")
            .await
            .unwrap_err();
        assert_eq!(error.to_string(), "duplicate_device_name");
        assert_eq!(stored.lock().unwrap().as_slice(), updated);
        server.abort();
        Ok(())
    }

    #[tokio::test]
    async fn local_exchange_honors_cancellation_token() -> Result<()> {
        let root = tempfile::tempdir()?;
        let mut settings = SyncSettings::default();
        settings.local.path = root.path().to_string_lossy().into_owned();
        let cancel = CancellationToken::new();
        cancel.cancel();
        let err = exchange(
            &settings,
            "alpha.json",
            br#"{"device":"alpha","days":{}}"#,
            "id-1",
            &cancel,
        )
        .await
        .unwrap_err();
        assert_eq!(err.to_string(), "sync_cancelled");
        Ok(())
    }

    #[test]
    fn webdav_rejects_doctype_and_ssh_quotes_metacharacters() {
        let xxe = br#"<!DOCTYPE foo [<!ENTITY xxe "boom">]><d:multistatus xmlns:d="DAV:"/>"#;
        assert!(dav_hrefs(xxe, |_| Ok(())).is_err());

        let mut quoted = String::new();
        quote_shell_arg(&mut quoted, "a'b; rm -rf /; $(whoami)");
        assert_eq!(quoted, "'a'\\''b; rm -rf /; $(whoami)'");

        let wrapped = wrap_posix_sh("echo 'ok'\r\nexit 0");
        assert!(wrapped.starts_with("sh -c 's=$(printf %s "));
        assert!(wrapped.contains("|| exit 127; eval \"$s\"'"));
        assert!(!wrapped.contains('\n'));
        assert_eq!(wrap_posix_sh("\r\n"), "sh -c ':'");
    }
}
