# Changelog

## Unreleased

- Fix catastrophic regex backtracking (`MALFORMED_DIVIDER_LINE`) when parsing batch translation outputs containing long horizontal rules (such as `---...---`), preventing V8 service worker freezes during long-page translation.
- Redesign extension RPC for MV3 service worker restarts: send unary calls over isolated `runtime.sendMessage` requests with explicit cancellation and automatic backoff retries (downgrading `cleanCache` on replay), isolate streaming/subscription calls onto short-lived per-call ports without SW `setInterval` keep-alives, and register background RPC listeners synchronously at startup.
- Classify RPC transport disconnects and timeouts as retryable network errors instead of API errors, keep error retries cache-first without deleting existing IndexedDB entries, add request/stream-idle timeouts for LLM and traditional translation services, auto-reconnect `queueStatus` subscriptions and `cacheSnapshot` leases, prevent transient disconnects from permanently blacklisting page context, fix async cleanup cancellation in `createTranslation`, and skip redundant settings writes during SW startup.
- Handle paused RPC cancellation without unhandled rejections, and stop cancelled or disconnected iterators when they resume.
- Dispatch cache-missed page batches as soon as a model slot is available, without waiting for an additional scan task.
- Preserve only cache entries actually evicted while a full-page scan is active, without reading or duplicating the entire cache. Release them after scanning and pending batches finish, as well as on cancellation or disconnection; invalidate deleted and cleared entries and prefer current cached values.
- Wrap long settings labels so their switches remain visible in narrow, enlarged windows.
- Report the model that returned each page-translation result, including cache hits and fast fallback requests. Keep page request activity and result identity independent of summary, selection and input panels so the popup reflects the page's own state.

- Keep the selection menu in the browsing controls and load translation or explanation panels only after an action, preserving the selected text through loading. Recover frame communication and establish a fresh RPC connection after a background restart without replaying submitted requests.
- Merge cached items and fallback sub-batches by their original positions, reuse source-language detection and model selection, and keep successful translations available when cache storage fails. When the primary model cannot be resolved, validate the backup prompt and serve its cached results before preparing page context.

- Load only the selected settings section, add localized search that focuses the requested control, and retain navigation history and Prompt deep links. Read cache details on demand, refresh after clearing, and protect unsaved editors when changing sections.

- Put current-page translation and restoration on the popup home screen, separate the extension switch from site automation, and stream actual page status while the popup is open. Fit text input, submission, results and copying in the standalone window, with history loaded on demand and wide screens arranged side by side.

- Save settings through one background coordinator with field updates and stable collection identifiers. Preserve concurrent edits across extension pages and website adaptation, serialize per-URL state updates, and show confirmed save failures with retry and recovery.

- Keep page translation in the ready browsing controls, retain its paragraphs while opening translation panels or summaries, and share progress and document styles across those views. Load Markdown and math renderers only when formatted output needs them.
- Dispatch the first available cache batch separately, reuse completed cache preflights and equivalent in-flight requests, and let subscribers cancel independently. Keep forced retries separate and continue translation when a cache preflight fails.

- Share paragraph ownership across visible and full-page translation. Automatically recover changed text, release empty batches and removed DOM nodes, and preserve surviving result indices without repeating their requests.

- Load translation and summary capabilities on demand while keeping floating controls and the first shortcut available. Keep idle frames lightweight, run automatic language detection in the background, and load math styles only for rendered formulas. Cancel pending mounts on disable and dispatch the initial visible batch on the next frame.

- Remove 21 unused components and legacy helpers while retaining active loading controls, model queues, migrations, and prompt templates.

- Decouple fallback requests from the primary model's flow-control limits: when a primary channel fails (e.g. HTTP 429 rate limits, exhausted balance, or upstream errors), queued and incoming fallback-capable requests immediately bypass the primary queue under exponential backoff (2s up to 30s, resetting on recovery or credential changes) with fast-fail SDK retries (`maxRetries: 0`) on primary. Oversized batch translations are sub-batched in the background to honor the fallback model's own `maxBatchSize` and `maxTokensPerBatch`, full-page batch scheduling hot-updates its concurrency and batch limits in place without rebuilding translated paragraphs, and the progress indicator tracks the active fallback queue.
- Configure an optional fallback model (empty by default, with independent thinking effort when supported) in the settings page for each feature that uses models: in-text translation, floating translation, floating explanation, input translation, summary, page context, webpage adaptation, and website rule overrides. When the primary model fails on non-abort requests, unary, batch thin-cache, and streaming requests automatically fall back using the backup model's own queue, cache, and usage statistics.
- Translate a paragraph as a whole after its inline text fades in, including when a page reuses the same paragraph for a later scene. Keep other paragraphs available during the reveal and honor cancellation in one-shot scans.
- Preserve inline code, keyboard/sample/variable text, superscripts, subscripts, and footnote markers during in-text translation. Opaque placeholders avoid literal lookalikes in the page, and the original nodes are cloned back to keep markup, classes, and marker links. Footnote links that wrap prose still send the label for translation. Missing, duplicate, or unknown placeholders produce localized retryable errors for translated items. Cloned nodes omit active elements, duplicate IDs, inline event handlers, and unsafe URL schemes. Placeholders wrapped in inline code by the model are recovered during rendering.
- Keep summary and translation popup gestures attached to the pointer when it crosses an iframe, and stop resizing as soon as the gesture ends.
- Summarize articles embedded in a visible iframe when the surrounding page has no article text and a single main frame can be identified.
- Recover settings that mix legacy model IDs with per-feature model selections, preserving existing thinking overrides.

- Configure thinking effort separately for each translation, explanation, summary, page-context, and webpage-adaptation feature, including website rules and the translator window. Feature settings inherit the model's default unless explicitly overridden; Off remains an explicit override. Changing models in the popup preserves the feature's effort. Settings migrate to v15, and translation caches, page-context caches, and adaptation cooldowns distinguish the effective effort.
- Translate long full pages progressively: loading placeholders are mounted only for batches the selected model has room for, instead of for every paragraph at once, which removes the memory spike on very long pages. Full-page batches are looked up in the cache first, in rounds as wide as the model's request concurrency, so cached batches render without taking model slots, even behind pending requests. Cache reads share one IndexedDB connection and one transaction per batch, and in-text Markdown results and the language icon no longer retain reactive state per paragraph.
- After a service rate limits a regular or streaming request (HTTP 429), hold that model's queue for 2 seconds, then let one request through at a time until one succeeds. The rate-limited request itself still fails.
- Use a website rule's in-text translation model for the translation requests themselves; previously only its batch limits were applied.

- Translate visible margin notes marked `aria-hidden`, read-only article content, and text marked `data-nosnippet`; continue excluding actual editors, explicit hidden/no-translate regions, and visually hidden duplicates.
- Recheck newly visible content after visibility attributes, CSS animations/transitions, or viewport dimensions change, and keep hidden inline text out of translation inputs. Preserve paragraph boundaries during inline attribute rescans and track visible text coverage, and split pending ranges at hidden descendants (including empty containers), preserve source-backed formulas so newly revealed inline text is recovered without overlapping translations.
- Allow webpage adaptation to recover explanatory `aside` content and reject suggestions that discard it solely because it is an `aside`.
- Retain valid entries when a model suggestion contains an invalid selector, while requiring the full retained patch to pass extraction and content-preservation checks before saving.
- Avoid repeated suffix scans when redacting email candidates in long adaptation snapshots.
- Notify Sean Goedecke's existing margin-note layout when translated notes resize, preventing stale note positions after translation.
