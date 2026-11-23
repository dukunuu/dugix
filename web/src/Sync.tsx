import { For, Show, createSignal, onCleanup, onMount } from "solid-js";
import { DugixApi } from "./api";
import { forgetDevice, knownDevices, type KnownDevice } from "./devices";
import type { DugixStore } from "./state";
import { Icon } from "./ui";

interface SyncState { device_id: string; device_name: string; peers: { peer_id: string; table: string; last_synced_at: string | null }[] }
interface FileChange { space_id: string; name: string; hash: string; size: number }
interface Changeset { device_id: string; files: FileChange[]; rows: unknown[]; tombstones: unknown[] }

function saveBlob(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a"); link.href = url; link.download = name; link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function SyncPage(props: { store: DugixStore }) {
  const [state, setState] = createSignal<SyncState>();
  const [devices, setDevices] = createSignal(knownDevices());
  const [url, setUrl] = createSignal("");
  const [token, setToken] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [status, setStatus] = createSignal("");
  const [error, setError] = createSignal("");
  const [warnings, setWarnings] = createSignal<string[]>([]);
  let disposed = false;
  onCleanup(() => { disposed = true; });
  async function refresh() {
    try { const next = await props.store.api.request<SyncState>("/v1/sync/state"); if (!disposed) setState(next); }
    catch (error) { if (!disposed) setError(String(error)); }
  }
  onMount(() => void refresh());
  function choose(device: KnownDevice) { setUrl(device.url); setToken(device.token ?? ""); }
  async function transfer(from: DugixApi, to: DugixApi, files: FileChange[]) {
    for (const [index, file] of files.entries()) {
      if (disposed) return;
      setStatus(`Transferring ${index + 1}/${files.length}: ${file.name}`);
      const query = new URLSearchParams({ space_id: file.space_id, name: file.name, hash: file.hash });
      try {
        try { await to.binary(`/v1/sync/blob?${query}`); continue; } catch { /* Missing or outdated destination blob. */ }
        const blob = await from.binary(`/v1/sync/blob?${query}`);
        await to.request(`/v1/sync/blob?${query}`, { method: "PUT", headers: { "Content-Type": "application/octet-stream" }, body: blob });
      } catch (error) { if (!disposed) setWarnings((previous) => [...previous, `${file.name}: ${String(error)}`]); }
    }
  }
  async function sync() {
    if (!url().trim() || !token().trim()) return;
    setBusy(true); setError(""); setWarnings([]); setStatus("Connecting to peer…");
    try {
      const peer = new DugixApi(url().trim(), token().trim());
      const [local, remote] = await Promise.all([props.store.api.request<SyncState>("/v1/sync/state"), peer.request<SyncState>("/v1/sync/state")]);
      if (disposed) return;
      if (local.device_id === remote.device_id) throw new Error("Choose a different host to sync with.");
      const outgoing = await props.store.api.request<Changeset>(`/v1/sync?peer_id=${encodeURIComponent(remote.device_id)}`);
      if (disposed) return;
      setStatus("Merging changes…");
      const incoming = await peer.request<Changeset>("/v1/sync", { method: "POST", body: JSON.stringify(outgoing) });
      const ack = await props.store.api.request<Changeset>("/v1/sync", { method: "POST", body: JSON.stringify(incoming) });
      // Metadata acknowledgements can advance before blob transfers succeed.
      // Full manifests make unchanged missing blobs retryable on every exchange.
      const [localFiles, remoteFiles] = await Promise.all([
        props.store.api.request<Changeset>("/v1/sync"), peer.request<Changeset>("/v1/sync"),
      ]);
      const remoteHashes = new Map(remoteFiles.files.map((file) => [`${file.space_id}/${file.name}`, file.hash]));
      await transfer(props.store.api, peer, localFiles.files.filter((file) => remoteHashes.get(`${file.space_id}/${file.name}`) === file.hash));
      await transfer(peer, props.store.api, remoteFiles.files);
      await peer.request("/v1/sync", { method: "POST", body: JSON.stringify(ack) });
      if (disposed) return;
      setStatus(warnings().length ? "Metadata merged. Some files could not be transferred; details below." : "Sync complete.");
      await refresh(); await props.store.refresh();
    } catch (error) { if (!disposed) { setError(String(error)); setStatus("Sync stopped. You can retry safely."); } }
    finally { if (!disposed) setBusy(false); }
  }
  async function exportBundle() {
    setBusy(true); setError("");
    try { saveBlob(await props.store.api.binary("/v1/sync/bundle"), "dugix-sync.zip"); if (!disposed) setStatus("Sync bundle downloaded."); }
    catch (error) { if (!disposed) setError(String(error)); }
    finally { if (!disposed) setBusy(false); }
  }
  async function importBundle(file: File) {
    if (!window.confirm(`Merge the sessions, settings, deletions and files in ${file.name} into this host?`)) return;
    setBusy(true); setError("");
    try {
      if (file.size > 64 * 1024 * 1024) throw new Error("Bundles must be 64 MiB or smaller.");
      const reply = await props.store.api.binary("/v1/sync/bundle", { method: "POST", body: file, headers: { "Content-Type": "application/zip" } });
      saveBlob(reply, "dugix-sync-reply.zip");
      if (disposed) return;
      setStatus("Bundle merged. Import the downloaded reply on the sending host to complete the exchange.");
      await refresh(); await props.store.refresh();
    } catch (error) { if (!disposed) setError(String(error)); }
    finally { if (!disposed) setBusy(false); }
  }
  return <div class="sync-page"><div class="section-head"><Icon name="globe" size={16} /><div><h2>Sync and devices</h2><p class="muted small">{state()?.device_name} · {state()?.device_id}</p></div></div><p class="muted small">Sync merges all spaces using the host's conflict rules. Provider credentials stay on each host.</p>
    <Show when={error()}><p class="error-banner" role="alert">{error()}</p></Show><Show when={status()}><p role="status" class="muted small">{status()}</p></Show>
    <fieldset disabled={busy()} class="sub-card"><div class="sub-head"><strong>Sync with a host</strong></div><div class="form-grid"><label class="field">Peer host URL<input type="url" value={url()} placeholder="http://127.0.0.1:8643" onInput={(event) => setUrl(event.currentTarget.value)} /></label><label class="field">Peer bearer token<input type="password" autocomplete="off" value={token()} onInput={(event) => setToken(event.currentTarget.value)} /></label></div><div class="form-actions start"><button class="primary" disabled={!url() || !token()} onClick={() => void sync()}>Sync now</button></div></fieldset>
    <Show when={warnings().length}><ul class="warning-list"><For each={warnings()}>{(warning) => <li>{warning}</li>}</For></ul></Show>
    <div class="sub-card"><div class="sub-head"><strong>Offline exchange</strong><span class="muted small">Move a bundle by hand when hosts cannot reach each other.</span></div><div class="form-actions start"><button disabled={busy()} onClick={() => void exportBundle()}>Download sync bundle</button><label class="button-like">Import sync bundle<input class="visually-hidden" type="file" accept=".zip" disabled={busy()} onChange={(event) => { const file = event.currentTarget.files?.[0]; if (file) void importBundle(file); event.currentTarget.value = ""; }} /></label></div></div>
    <div class="sub-card"><div class="sub-head"><strong>Remembered hosts</strong></div><For each={devices()} fallback={<p class="muted small">No remembered hosts.</p>}>{(device) => <article class="list-row"><Icon name="globe" size={15} class="row-icon" /><div class="row-main"><strong>{device.name}</strong><small>{device.url}</small></div><div class="row-actions"><button disabled={busy()} onClick={() => choose(device)}>Use for sync</button><button class="danger" disabled={busy()} onClick={() => setDevices(forgetDevice(device.hostId))}>Forget access</button></div></article>}</For></div>
    <div class="sub-card"><div class="sub-head"><strong>Recent sync</strong></div><For each={state()?.peers ?? []} fallback={<p class="muted small">No sync history yet.</p>}>{(peer) => <p class="muted small">{peer.peer_id} · {peer.table} · {peer.last_synced_at ?? "never"}</p>}</For></div>
  </div>;
}
