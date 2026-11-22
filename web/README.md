# Dugix Chat web client

Build the SolidJS client and serve it directly from `dugix host`:

```sh
cd web
npm ci
npm run build
cd ..
cargo run -- host
```

Open `http://127.0.0.1:8643` and enter the host bearer token. The client defaults
to its own origin and discovers the host at `/.well-known/dugix`. No Vite server
is needed in production. `dugix host` serves `web/dist` relative to its working
directory; for an installed binary or service set `DUGIX_WEB_DIR` to an absolute
path containing the built `index.html` and `assets/` directory. Distribute that
directory alongside the binary; the build is not embedded in the Rust executable.

The public web assets and discovery endpoint contain no credentials. API calls
and SSE still require a bearer token. Tokens stay in `sessionStorage` by default;
remembering access across browser sessions is opt-in. Generated `/apps/` pages
receive a CSP sandbox with an opaque origin, preventing them from reading the
client's browser storage. App scripts, forms and downloads remain enabled;
apps should use their capability-scoped KV API instead of browser localStorage.

The client mirrors the terminal UI. The sidebar lists every space as a
collapsible folder of its conversations (a `+` creates a space inline; folder
state is remembered per browser), and each space opens its own screen with its
conversations, instructions and memory chapters (tidy, share, edit as text).
Screens have stable hash routes (`#/space/<id>`, `#/tools/usage`,
`#/settings/providers`, …):

- **Chat** — streamed answers, display panels, tool calls, research gates, tool
  approvals (`y`/`a`/`n`), the message queue, retry/undo/compact/export from the
  conversation menu, and a composer with slash-command completion, image
  attachments, a chat/agent mode chip, a context meter and a model chip.
  The model chip (also `Ctrl`/`Cmd` + `/`) opens a searchable picker with
  favorites, providers, context size, price and per-model reasoning effort.
  Interactive `dugix-ui` panels in replies run live: the host owns each
  panel's session exactly as the terminal does, so buttons, inputs, tables,
  charts, canvases, quizzes, timers and live-data loads work in the browser,
  state is saved under the terminal's panel key, send actions put the reply
  in the composer for review, and the star pins a panel as a mini-app.
- **Research** — live stages, gates, steering, reports and citations.
- **Tools** — files, images, videos and scripts; apps and pinned panels; the
  library with a studio (slides rendered by the host's deck renderer, docs,
  sheets, export to PDF/PPTX/DOCX/XLSX/…, rename, duplicate, delete, and
  comments routed into the conversation); usage; and the harness report.
- **Automation** — scheduled agent and research jobs, watches, swarm rosters,
  skills and MCP connectors (enable, per-tool policy, import; remote servers
  from anywhere, local command servers only from a browser on the host
  machine itself — a direct loopback connection with no proxy headers).
- **Agents** — the fleet board: start, steer, check, merge and stop agent CLIs.
- **Settings** — one page with sections for conversation, generation, models,
  search, appearance (light/dark/system, per browser), privacy (incognito,
  training), providers and local inference, the base system prompt, sync and
  devices, and the full key and command reference.

Slash commands are parsed by the host exactly as the terminal parses them
(`/v1/console/run`); commands that open a terminal popup route to the matching
screen: `/view` opens an image viewer, `/pin-panel` pins the newest panel,
`/studio` opens the studio, `/quit` disconnects. `/vim` and `/motion` change
the same keymap and motion settings the terminal uses (vim keys apply to the
composer; motion off stops panel animation and UI transitions).
`Ctrl`/`Cmd` + `K` searches recent conversations across spaces, harpoon pins,
spaces, screens and commands; `Alt` + `1`–`9` jumps to a harpoon slot and
`Alt` + `Shift` + `1`–`9` (or `/harpoon pin <n>`) pins the open chat. Harpoon
pins are stored on the host (`harpoon_pins`), so the terminal and every
browser share the same nine slots. Files support scoped upload (64 MiB limit, no
overwrites), verified downloads and image previews. Chat accepts image uploads
and clipboard images up to 10 MiB; incognito image attachments use temporary
storage that is cleaned up with the conversation.

The Apps library supports browsing, registration, removal, launch, sandboxed
previews, builds and editing existing UTF-8 source files up to 1 MiB. Saves
reject stale revisions. Hidden files, symlinks and node_modules are excluded.
API keys are write-only and device login opens in the browser using a
verification code.

Sync supports browser-mediated exchanges with another host and offline ZIP
bundles. Merges use the existing host conflict rules and verified blob transfer.
Peer tokens are held in memory unless access was explicitly remembered.
Provider/media integrations require the corresponding configured provider or
local tools; automated checks mock external services.

## Development and checks

```sh
cd web
npm ci
npm run dev          # proxies /v1 and discovery to 127.0.0.1:8643
npm run build        # TypeScript check and production build
npx playwright install chromium
npm test             # desktop/mobile smoke tests with mocked API and SSE
```

`tests/live-host.spec.ts` runs the built client against a real `dugix host`
(throwaway HOME, local inference pointed at a stub OpenAI-compatible server
that replies with the terminal's panel gallery), and
`tests/live-commands.spec.ts` types every command from the host's own catalog
into the browser and checks its effect on screen or on the host; a catalog
command without a check fails it. Both run automatically when a debug build of
`dugix` exists (or `DUGIX_BIN` names one) and are skipped otherwise; CI runs
them after the Rust gate. `tests/live-real-model.spec.ts` asks a real model
(OpenRouter) for a panel and drives whatever controls it writes; it spends a
few cents, so it only runs with `DUGIX_REAL_OPENROUTER_KEY` set (optionally
`DUGIX_REAL_MODEL` as a picker search). Its "panel kinds" test asks each model
in `DUGIX_REAL_MODELS` (comma list) for a quiz, chart, table, form and canvas
game and operates whatever controls the model wrote (`DUGIX_REAL_KINDS` narrows
the kinds). The host sets `App::renders_panels`, so
browser chats get the panel-language prompt and broken-panel repair like the
terminal, without the terminal's local-only permissions. Parity is also checked in Rust: every catalog
command either runs on the host or has a browser route
(`host::console::tests`), and every panel program the terminal is tested with
runs through the host panel route with each control exercised
(`interactive::web_parity_tests`).

To use an existing Chromium installation:
`CHROMIUM_PATH=/usr/bin/chromium npm test`.

Run `scripts/check.sh` at the repository root for the Rust gate, plus
`npm --prefix web run build` and `npm --prefix web test` for web changes.
CI runs all three. Browser tests use mocked data and never contact a provider.

`VITE_DUGIX_URL` can override the default origin for development. Enter credentials
in the pairing form; do not bake real tokens into distributed builds using
`VITE_DUGIX_TOKEN`.

## Workspace API

All routes below require `Authorization: Bearer …`:

- `GET /v1/spaces`: spaces and the active space ID.
- `POST /v1/spaces?name=…`: create a space.
- `POST /v1/command` with `{"SwitchSpace":{"name":"…"}}`: switch spaces.
- `GET /v1/files?space_id=…`: file metadata (defaults to the active space).
- `PUT /v1/files?space_id=…&name=…`: upload a new file as a binary body.
- `GET /v1/sync/blob?space_id=…&name=…`: download verified file bytes.
- `POST /v1/attachments?space_id=…`: attach an image binary using the chat
  clipboard workflow, returning the Markdown reference for the composer.

URL-encode query values. Uploads capture the selected space ID so switching the
workspace during a request cannot send a file to the wrong space.

Apps API (bearer authentication required):

- `GET /v1/apps?space_id=…`: app names, capability launch paths and served directories.
- `GET /v1/apps/files?space_id=…&name=…`: bounded source-file catalog.
- `GET /v1/apps/source?space_id=…&name=…&path=…`: UTF-8 content and revision hash.
- `PUT /v1/apps/source?space_id=…&name=…&path=…`: save `{ "content": "…", "hash": "…" }` using the revision returned by GET.

Additional authenticated surfaces:

- `/v1/media`, `/v1/media/blob`, `/v1/media/action`: media catalogs, binary
  downloads, OCR, attachments, renaming and script editing/execution.
- `/v1/research/<session-id>` with `/answer`, `/steer`, `/stop`, `/citations`
  and `/context`; `/v1/research/start` starts a new project.
- `/v1/swarm`, `/v1/skills`, `/v1/watches`: management state and actions.
- `/v1/settings`, `/v1/settings/document`, `/v1/login`: configuration,
  revision-checked documents and provider enrollment.
- `/v1/sync/state` and `/v1/sync/bundle`: peer history and offline exchange.
- `PATCH`/`DELETE /v1/sessions/<id>`: rename or delete a conversation.
- `/v1/console/*`: the terminal-parity read surface — `commands` (catalog and
  skills), `tree` (every space with its conversations), `state` (work mode,
  reply style, training, queue, context, pending tool approval, local runtime),
  `models` (backend, context, price, favorite, reasoning efforts), `jobs`,
  `connectors`, `memory`, `harness`, `library` and `agents`. Writes:
  `POST favorite`/`reasoning` (model preferences), `space/rename`,
  `space/delete`, and `run` (`{"line":"/…"}`, parsed like the terminal; the
  reply says whether the command was run or is a popup for the client to show),
  `pref` (keymap/motion), `connector/local` (loopback only), `panel`
  (`{"op":"open"|"open_pinned"|<interaction>|"pin"|"close", "id": …}` returning
  the evaluated panel view), `pinned`, and `studio` (`GET ?path=`,
  `GET studio/slide?path=&id=&width=`, `POST studio/export|rename|duplicate|delete`).
  Older hosts without it fall back to `/v1/spaces` and the snapshot.

Script runs have a 30-second deadline and a 1 MiB limit per output stream.
They run outside the app actor so chat and SSE remain responsive.
