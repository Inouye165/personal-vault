# Personal Vault engineering instructions

Work from the active repository checkout. Use an isolated checkout for new work and leave the older `D:\organizer` checkout read-only.

## Branches and test builds

- Start a task-specific branch from current `main` before editing. Continue existing work on its task branch. Commit and push only to that branch and open a pull request into `main`. Merge after Ron approves. Keep production releases separate from branch testing.
- Give Ron a clearly identified Electron test build from the branch, with the commit SHA, launch path, and short test steps. Use an isolated app profile, catalog, vault and sample files. Verify those paths before handing it over. An unpacked desktop build works for UI review. Use an isolated installer candidate when testing installation.

## User experience

- For tasks that change the UI or user-facing wording, read [UI Design Guide](docs/ui-design-guide.md), [Consumer Experience Guidelines](docs/consumer-experience-guidelines.md), and [Consumer UX Acceptance Matrix](docs/consumer-ux-acceptance-matrix.md) before making changes, and review the acceptance matrix before finishing.

- Write for first-time, nontechnical users. Use plain language that explains what they can do, what is happening, and what to do next.
- Prioritize personal content over administration.
- Give each task or setup state one clear primary action where the user encounters it.
- Automate routine technical work once authorized; keep implementation terms inside advanced settings or details.
- Explain optional features in terms of user benefits. Never make optional setup look like a critical failure, and never conceal genuine failures or data-protection risks.
- Keep already-available content accessible during background work, and show accurate progress and completion feedback.
- Preserve user choices across restarts.
- Avoid redundant buttons, repeated messages, and duplicate navigation paths.
- Clearly distinguish originals, managed vault copies, and backups.
- Show controls when they are usable; if a control must remain visible while unavailable, explain why and offer the next action.
- Communicate status and recovery through text as well as visual styling. Verify keyboard use, focus, contrast, and readability at ordinary desktop and laptop dimensions.
- Evaluate every new feature for usability regressions before merging.

## Source files and privacy

- Keep originals read-only during discovery, classification and import. Never alter, overwrite, touch or move them. Never automate source deletion, including during deduplication.
- Record the exact original filename, absolute path, filesystem creation and modification timestamps, byte size and SHA-256 as immutable facts. Keep derived dates, locations, classifications and tags separate. Leave capture date and location unknown when evidence is absent.
- Treat removing a catalog entry, deleting a vault copy and deleting an original as separate operations. Original deletion requires explicit, guarded user confirmation.
- Verify the hash before reporting a successful vault copy. Preserve metadata in portable sidecars or catalog backups. Keep personal files, metadata and extracted content on-device unless the user explicitly enables a feature that sends them elsewhere.

## Electron boundaries and security

- Keep native operations and background jobs in `src/main`, the narrow typed `window.api` bridge in `src/preload`, and Zod contracts in `src/shared`. The React renderer in `src/renderer` has no direct Node or filesystem access.
- Keep `contextIsolation: true`, `nodeIntegration: false` and `sandbox: true`. Bundle all preload dependencies except `electron`.
- Validate incoming and outgoing IPC payloads and acknowledgements with Zod. Each handler verifies the sending WebContents, top-level frame and trusted app URL.
- Allow navigation only to the packaged app document or the single configured development origin. Deny popups and arbitrary URLs in `shell.openExternal`. Enforce CSP in response headers and the app meta tag:

  ```text
  default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data:; connect-src 'self';
  ```

## Verification and scope

- Stay within the assigned scope. Start behavior changes with a failing test, implement the smallest complete fix, then refactor.
- Run `npm run build`, `npm test`, `npm run typecheck`, `npm run lint` and `npm run format:check`. Build before testing in a clean checkout so the generated document classification worker exists. See [README.md](README.md) and [package.json](package.json) for specialized checks. For Windows line-ending mismatches, also check changed files with Prettier and report any baseline failures.
- For runtime changes, verify the real Electron bridge with the applicable smoke check and exercise the changed user flow. Confirm IPC results and check for preload and renderer errors.
- Keep architecture, handoff, task and README documentation accurate where the change affects them. Record which checks ran and any gaps.

## Feature-completion checklist

Before reporting any feature or approved improvement complete:

1. **Branch inclusion:** Verify every approved commit or cherry-pick is actually present on the intended target branch (not stranded on an unmerged feature branch or superseded PR). Record branch/PR status in [docs/branch-audit-report.md](docs/branch-audit-report.md) when reconciling older branches.
2. **Packaged app verification:** Rebuild (`npm run build:unpack`) and verify the real unpacked Electron executable (`smoke:unpacked` plus the relevant `verify:*:unpacked` scripts) — unit tests alone do not prove the packaged app contains the change.
3. **CI regression gate:** Confirm `.github/workflows/pr-verify-windows.yml` runs the applicable deterministic check(s) on pull requests targeting `main` without exposing release credentials or real accounts.
4. **Honest reporting:** Disclose any skipped checks (e.g., model-weight-dependent verifiers when weights are absent), simulated providers (never claim live Google Drive verification from TEST MODE simulations), and baseline formatting differences.
