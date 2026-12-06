# Personal Vault UI Design Guide

Use Backup & Restore as the reference for tone and flow. Across Personal Vault, people should be able to tell where they are, what they can do, and what happened.

## Who uses it

- **First-time and less technical users** need a plain-language goal, a recommended default, and one clear next action. They should be able to scan, search, save, or restore without knowing implementation terms.
- **Returning users** need quick access to their library, recent status, and incomplete work. Collapse successful setup so browsing and search stay close to the top.
- **Advanced users** need discoverable controls for scope, filters, file locations, OCR, and diagnostics. Use **Options**, **Details**, or a compact menu near the feature. Keep the same basic workflow.
- **Keyboard and assistive technology users** need descriptive labels, visible focus, usable dialogs, readable layouts at narrow widths, and status conveyed in words.

## Shared patterns

- Use familiar page titles, short descriptions, consistent spacing and card styles, and one primary action per task. Add step numbers only when the sequence is visible.
- Lead with the outcome. Explain privacy, downloads, and storage in plain language before a commitment. Show sizes users need to make a decision. Put provider names and implementation details under **Details**.
- Acknowledge a click immediately. Keep browsing available during long jobs. Show the current activity and measured progress. Use a waiting state when the total is unknown. Use time estimates only when measured.
- Preserve completed work on interruption. Show one useful retry or resume action. Summaries should report actual successes and link to reasons for skipped items.
- Keep names, thumbnails, **Gallery** and **List** consistent between browsing and search. Show best matches first. Put scores, excerpts, and technical search diagnostics in an optional view or disclosure.
- Use **Search by filename** when that is the only available capability. Say what a broader search covers. Explain when text recognition can read words while visual search is unavailable.
- When adding folders, keep the folders the user has already picked and show how they can find files immediately. Offer optional content search before scanning so setup can start as soon as the files are ready. Returning to a search should reflect setup completed in another view.
- On review and duplicate pages, name what is being reviewed, keep originals easy to identify, and label the actual effect of each action. On Backup & Restore, show the destination and verification status, and make opening a recovered copy easy.
- On completion, return the space to the library. Distinguish library totals from filtered results. Avoid unexplained status dots and use ordinary units in browsing views.

## UI review

Check a clean first run, a returning library, empty results, progress, partial success, interruption, and recovery as applicable. Test keyboard navigation, focus restoration, narrow and wide windows, and both themes. Verify that each button and status describes real behavior.
