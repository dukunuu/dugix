// The studio page's window transport, over HTTP to `dugix host`. Loaded before the
// studio's own modules, so they find `window.ipc` exactly as in the desktop app.
(() => {
  'use strict';
  const base = location.pathname.replace(/[^/]*$/, '');
  const outbox = [];
  let sending = false;
  let after = 0;
  let ended = false;
  const pending = [];

  window.ipc = { postMessage(body) { outbox.push(String(body)); void flush(); } };

  async function flush() {
    if (sending) return;
    sending = true;
    // One at a time, in order: the studio's queue relies on replies following requests.
    while (outbox.length && !ended) {
      const body = outbox.shift();
      try {
        const response = await fetch(`${base}ipc`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
        if (response.status === 404 || response.status === 410) end();
      } catch {
        deliver({ t: 'event', async: false, event: { event: 'Error', message: 'Lost the connection to Dugix. Check that the host is running.' } });
      }
    }
    sending = false;
  }

  function deliver(message) {
    pending.push(message);
    drain();
  }

  // Events can arrive before the studio's module has registered its handlers.
  function drain() {
    if (typeof window.studioEvent !== 'function') { setTimeout(drain, 30); return; }
    while (pending.length) {
      const message = pending.shift();
      if (message.t === 'event') (message.async ? window.studioAsyncEvent : window.studioEvent)(message.event);
      else if (message.t === 'pick') pick(message);
      else if (message.t === 'download') download(message);
      // Focus and comments are for the conversation beside this page, as in the terminal.
      else if (message.t === 'link') {
        try { parent.postMessage({ dugixStudio: 'link', session: base, message: message.message }, location.origin); } catch { /* not embedded */ }
      }
    }
  }

  async function listen() {
    while (!ended) {
      try {
        const response = await fetch(`${base}events?after=${after}`, { cache: 'no-store' });
        if (response.status === 404 || response.status === 410) { end(); return; }
        const { events, next } = await response.json();
        after = next;
        for (const message of events) deliver(message);
      } catch {
        await new Promise(resolve => setTimeout(resolve, 1500));
      }
    }
  }

  function overlay(text, actions) {
    const shade = document.createElement('div');
    shade.setAttribute('role', 'dialog');
    shade.setAttribute('aria-modal', 'true');
    shade.style.cssText = 'position:fixed;inset:0;z-index:2147483646;display:grid;place-items:center;background:rgba(0,0,0,.35);font:14px system-ui,sans-serif';
    const card = document.createElement('div');
    card.style.cssText = 'display:grid;gap:14px;max-width:340px;padding:20px 22px;border-radius:14px;background:var(--raised,#fff);color:var(--text,#111);box-shadow:0 16px 40px rgba(0,0,0,.25)';
    const label = document.createElement('p');
    label.style.margin = '0';
    label.textContent = text;
    const row = document.createElement('div');
    row.style.cssText = 'display:flex;gap:8px;justify-content:flex-end';
    for (const [name, run, primary] of actions) {
      const button = document.createElement('button');
      button.textContent = name;
      button.style.cssText = `padding:7px 14px;border-radius:999px;border:1px solid rgba(127,127,127,.35);background:${primary ? 'var(--accent,#222)' : 'transparent'};color:${primary ? 'var(--on-accent,#fff)' : 'inherit'};cursor:pointer;font:inherit`;
      button.onclick = () => { shade.remove(); run(); };
      row.append(button);
    }
    card.append(label, row);
    shade.append(card);
    document.body.append(shade);
    row.lastChild?.focus();
    return shade;
  }

  // An Open dialog: the person picks a file in the browser, the host saves it into the space.
  function pick({ id, title, accept }) {
    let answered = false;
    const answer = async file => {
      if (answered) return;
      answered = true;
      prompt.remove();
      const query = file ? `name=${encodeURIComponent(file.name)}` : 'cancel=1';
      try { await fetch(`${base}pick/${id}?${query}`, { method: 'POST', body: file || '' }); } catch { /* the studio times the dialog out */ }
    };
    const input = document.createElement('input');
    input.type = 'file';
    if (accept) input.accept = accept;
    input.addEventListener('change', () => void answer(input.files?.[0] || null));
    input.addEventListener('cancel', () => void answer(null));
    const prompt = overlay(title || 'Choose a file', [['Cancel', () => void answer(null)], ['Choose file…', () => input.click(), true]]);
    try { input.click(); } catch { /* the button above still works */ }
  }

  // A Save dialog: the studio wrote into the space's exports; the browser keeps a copy.
  function download({ token, name }) {
    const link = document.createElement('a');
    link.href = `${base}download/${encodeURIComponent(token)}`;
    link.download = name || 'download';
    document.body.append(link);
    link.click();
    link.remove();
  }

  function end() {
    if (ended) return;
    ended = true;
    const show = () => overlay('This studio session has ended. Open the file again from Dugix to keep editing.', [['OK', () => {}, true]]);
    if (document.body) show(); else addEventListener('DOMContentLoaded', show);
    try { parent.postMessage({ dugixStudio: 'ended' }, location.origin); } catch { /* not embedded */ }
  }

  void listen();
})();
