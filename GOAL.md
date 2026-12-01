# p2p-share improvement roadmap

This goal tracks the complete improvement plan from the project review. Each item
must preserve current collaboration, privacy, transfer, and offline behavior unless
the item explicitly improves that behavior.

## Phase 1 — reliability and safety

- [X] Clean up failed and abandoned IndexedDB file-transfer chunks.
- [X] Add an IndexedDB transfer index so completion does not scan every chunk.
- [X] Add transfer cancellation, timeout cleanup, and safe retry behavior.
- [X] Add session- and reload-resumable buffered/direct-to-disk transfers when the browser persists file handles; unsupported browsers still require a new destination.
- [X] Add Firestore signal expiry and participant field validation rules.
- [X] Add fail-closed App Check configuration for production; server-side rate limiting and room caps remain pending.
- [X] Add Firestore TTL deployment configuration for stale rooms, participants, and signals.
- [X] Add a Chromium browser-smoke job to CI for desktop and mobile layouts.

## Phase 2 — maintainability and accessibility

- [X] Extract Yjs persistence and cross-tab coordination into `useRoomPersistence`; collaboration, transfer, call, and project hooks remain pending.
- [X] Give dialogs unique accessible title/description IDs.
- [X] Add Escape handling, focus trapping, focus restoration, and background scroll locking.
- [X] Add browser smoke coverage for dialog keyboard dismissal; full keyboard-navigation audit remains pending.
- [X] Replace transfer, file-picker, drag-and-drop, worker, and IndexedDB `any` boundaries with explicit interfaces; third-party runtime declarations remain pending.

## Phase 3 — performance and product UX

- [X] Reduce whole-document autosave cost with bounded debounce and non-overlapping writes; snapshot compaction remains pending.
- [X] Lazy-load the workbench and runner panels; continue runtime-level lazy loading separately.
- [X] Add HTML-referenced JavaScript/CSS bundle budgets and enforce them in CI.
- [X] Add explicit offline/connecting/connected states and copyable connection diagnostics.
- [X] Add command-palette actions for connection diagnostics and snapshots; broader empty/error-state coverage remains pending.
- [X] Add active-file live cursor, selection presence, and follow-participant mode.
- [X] Add per-file active-user indicators and follow-participant cursor mode.
- [X] Add encrypted local room snapshots with selectable restore points and recent participant activity history.

## Phase 4 — advanced collaboration and file sharing

- [X] Add revocation for pending manual invites and cooperative temporary participant permissions.
- [X] Add reload-resumable range retries, bounded parallel provider-route racing, and a tested deterministic payload-range planner; child-stream integration remains pending.
- [X] Document the child-range parallel transfer contract and migration invariants in `docs/parallel-transfer-design.md`.
- [X] Add bounded transfer queue, priorities, cancellation, verification progress, and outgoing bandwidth limiting.
- [X] Add richer peer quality indicators and owner-controlled room announcements.
- [X] Add Markdown/SVG/Mermaid-style injection tests plus sandbox/CSP and iframe message-origin regression coverage.

## Validation contract

- [X] `npm run lint`
- [X] `npm test -- --run`
- [X] `npm run build`
- [X] Browser smoke tests at desktop and mobile viewports
- [X] Two-browser collaboration, reconnect, file transfer, and offline/reload checks
- [X] Static Firestore rules/index/TTL configuration check; live deployment review remains pending
- [X] Bundle-size budget check
- [X] Browser accessibility smoke coverage for dialog focus containment, Escape dismissal, and focus restoration

## Current slice

Transfer cleanup, cancellation, session/reload-resumable range retries, dialog
accessibility, autosave bounds, CI browser smoke coverage, lazy panels, bundle
budgets, App Check fail-closed configuration, persistence modularization, live
cursors/follow mode, participant activity, snapshots, preview security tests,
TTL cleanup, invite revocation, and validation gates are complete for this
iteration. Continue with large direct-file recovery, parallel multi-provider
downloads, transfer queues/bandwidth controls, temporary permissions, remaining
hook extraction, and two-browser/deployment validation.
