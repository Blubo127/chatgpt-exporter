# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

A Tampermonkey/Greasemonkey **userscript** that injects an "Export" menu into the ChatGPT web UI (`chatgpt.com` and the legacy `chat.openai.com`) and exports conversations to Text / Markdown / HTML / PNG / JSON. It is not a web app or a library — everything runs inside a page the project does not control.

## Commands

```bash
pnpm install         # pnpm only (packageManager is pinned); Node >= 20
pnpm dev             # vite dev server; opens a page that offers to install the dev userscript into Tampermonkey
pnpm build           # emits dist/chatgpt.user.js
pnpm test            # tsc --noEmit — TYPE CHECK ONLY, there is no test runner and no test files
pnpm lint            # eslint . (@pionxzh/eslint-config)
pnpm lint:fix
```

There are no unit tests, so "run a single test" does not apply. Verification is: `pnpm lint && pnpm test`, then load the built script in a browser against a real ChatGPT session.

Husky hooks: `pre-commit` → lint-staged eslint, `commit-msg` → commitlint (Conventional Commits, required — release-please derives releases and CHANGELOG from commit messages), `pre-push` → `pnpm test`.

`dist/chatgpt.user.js` is **committed to the repo** (it is the raw-GitHub install URL) but is regenerated and committed by the `build` GitHub Action on `chore: release*` commits. Never hand-edit it; don't bother committing it manually either.

## Build system specifics

- `vite-plugin-monkey` (config in `vite.config.ts`) generates the userscript banner: `@match` list, name/description per-locale pulled from `package.json`. **New ChatGPT URL shapes must be added to the `match` array** or the script won't run there.
- `jszip` and `html2canvas` are `externalGlobals` — loaded from jsDelivr via `@require`, not bundled. Import them normally; the plugin rewrites to globals.
- Preact, aliased over React by `@preact/preset-vite`. Import hooks from `preact/hooks` and context/`FC` from `preact/compat`, not `react`. `src/type.ts` exports the local `FC`.
- Injected CSS is re-appended every 300ms by a custom `cssSideEffects` hook, because ChatGPT's SPA strips foreign `<style>` tags.

## Architecture

### Injection (`src/main.tsx`)

ChatGPT is a SPA that constantly re-renders, so injection is defensive: `sentinel-js` watches for the account button selector **plus** a 1s `setInterval` sweep that re-injects into new targets and removes containers whose anchor left the DOM. A separate sentinel handler appends per-message `<time>` elements. Share pages get their own injection point. Every DOM selector here (`[data-testid="accounts-profile-button"]`, `[data-testid^="conversation-turn-"]`, `#thread`, …) is a ChatGPT implementation detail and is the most common thing to break.

### Data layer (`src/api.ts`, ~1100 lines — the core)

Talks to ChatGPT's own `/backend-api` with the page's session token (`/api/auth/session`, memoized), plus a `Chatgpt-Account-Id` header for team workspaces. Provides conversation fetch, conversation list/pagination, projects ("gizmos"), archive, delete, and a `probeApi()` health check the export dialog runs before a big job.

Conversations live in **two disjoint places**: `/conversations` returns only chats that are *not* in a project, and each project has its own `/gizmos/:id/conversations` list. The two page differently — the main list by numeric offset, projects by an opaque cursor that must be echoed back, never reconstructed from how many items you already hold. `fetchMergedConversations()` walks both and dedupes by id; its budget is deliberately **per source**, because a shared budget gets drained by a large main history before the first project is reached.

The important transform is `processConversation()`: the API returns a **tree** (`mapping`, keyed by node id, with `current_node` as the leaf). It walks parent links from the leaf up to the root to flatten the active branch, then:

- drops system messages, `model_editable_context` / `user_editable_context`, and anything `shouldSkipMessageInExport()` rejects (tool chatter, `thoughts`/`reasoning_recap`, visually-hidden messages, tool messages with no image payload),
- merges official "continue generating" continuation nodes (`mergeContinuationNodes`),
- optionally re-attaches thinking content when the setting is on.

`replaceImageAssets()` resolves `sediment://` / `file-service://` pointers into inlined data URLs so exports are self-contained.

`RateLimitError` + `RATE_LIMIT_HEADERS` logging feed the retry logic in `src/utils/queue.ts` (`RequestQueue`: per-item retries, exponential backoff on 429 capped at 5min, honours `Retry-After` in full, emits `progress` events the dialog renders).

### Exporters (`src/exporter/*.ts`)

Each module exports a matched pair with a stable signature:

- `exportToX(fileNameFormat, metaList)` — current conversation
- `exportAllToX(fileNameFormat, apiConversations, metaList, projectName, partIndex, totalParts)` — bulk, zipped

Every single-conversation entry point starts with the same two guards: `checkIfConversationStarted()` and `checkIfTemporaryChatIsExportable()`. Keep that pattern when adding a format.

`html.ts` fills placeholders in `src/template.html` (`{{title}}`, `{{content}}`, `{{avatar}}`, `{{theme}}`, …) — a fully standalone 666-line document. `markdown.ts`/`html.ts` round-trip content through mdast (`src/utils/markdown.ts`) to handle LaTeX and GFM. `image.ts` uses html2canvas over the live DOM and stages temporary style overrides through the `Effect` class (`src/utils/effect.ts`) so they are always torn down.

### Temporary chats (`src/temporaryChat.ts`)

Temporary chats have no id in the URL and are absent from the history list, so exporting one would otherwise silently export the most recent normal conversation. The workaround monkey-patches `unsafeWindow.fetch` **before page load**, clones the `/backend-api/f/conversation` SSE response, and scrapes `conversation_id` out of the stream. Only that field is read. `main()` calls `watchTemporaryChatId()` outside `onloadSafe` for this reason — don't move it.

### Settings & storage

`src/constants.ts` holds every `exporter:*` storage key. `src/utils/storage.ts` defines `ScriptStorage`, which cascades GM storage → `localStorage` → in-memory. React-land reads settings through `SettingContext` + `useGMStorage`; non-React code (exporters) reads `ScriptStorage` directly with the same key. Adding a setting means touching all four: `constants.ts`, `SettingContext.tsx` (including `resetDefault`), `SettingDialog.tsx`, and wherever it is consumed.

### i18n (`src/i18n.ts`, `src/locales/*.json`)

i18next with **English sentences as keys**. Nine locales, all currently at the same key count — add new keys to every file. Interpolated keys (`{{var}}`) must get their values passed to `t()`; i18next blanks out any variable it was not given, so a post-hoc `.replace()` on the result never matches. Language resolution: stored preference → ChatGPT's own `oai/apps/locale` → `navigator.language` → `en-US`.

### Styling

There is no Tailwind build. Components use Tailwind class names that ChatGPT's own stylesheet happens to provide; anything ChatGPT doesn't ship must be hand-written into `src/styles/missing-tailwind.css`. Project-specific styling lives in `src/style.css` under `--ce-*` CSS variables that map onto ChatGPT's theme variables so light/dark and the collapsed sidebar both work.

## Conventions

- 4-space indent, no semicolons, single quotes — enforced by eslint, not prettier (`prettier.enable: false`).
- Comments in this codebase explain *why a workaround exists* (which ChatGPT behaviour forced it), not what the code does. Match that.
- `EXPORT_OPERATION_BATCH = 100` bounds both the API fetch loop and archive part size; it is deliberately not user-configurable.
