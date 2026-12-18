# Personal Vault UI Design Guide

Personal Vault should feel like one calm, private photo and document library. Use Backup & Restore for tone and flow, and use Photos and Documents for library layout. Each screen should make it clear where people are, what they can do, and what happened.

Before changing a screen, inspect the existing Gallery, Documents, and Backup & Restore views. Reuse their controls, card patterns, and styles. Extract a shared component when browsing and results need the same presentation.

## 1. Who uses it

- **First-time and less technical users** need a plain-language goal, a sensible default, and one clear next action.
- **Returning users** need quick access to their library, recent status, and work they can resume. Collapse completed setup and put files close to the top.
- **Advanced users** need access to scope, filters, file locations, text recognition, and diagnostics. Put these tools under **Options**, **Details**, or a compact menu.
- **Keyboard and assistive technology users** need descriptive labels, visible focus, readable layouts, and status in words as well as color.

## 2. Core principles

1. **Same library, filtered.** Browsing and search use the same Gallery and List, thumbnails, and file actions. Apply these patterns to review screens where the task allows.
2. **Start with the outcome.** Use labels like **Search inside documents** and **Continue to Photos**.
3. **One primary action per task.** Give each task section one clear primary button. Use secondary controls for other actions.
4. **Show details when people need them.** Keep the default view focused on the task. Put technical settings and diagnostics behind a disclosure.
5. **Describe actual behavior.** Counts reflect real results, progress reflects measured work, and a status tells the user what happened or what to do next.

## 3. Page layout

Use this order, omitting sections that do not apply.

1. Page title, optional one-line description, and primary action.
2. Current setup or progress, or a compact status when the work is complete.
3. Search and one quiet, collapsed **Filters** control.
4. Library or results with **Gallery** and **List** where applicable.

Keep the first row of files visible without scrolling at a typical laptop window size. Let the existing app header carry the search field on pages that use it. Put a result count near the results and keep setup help compact.

## 4. Shared components and styles

| Component      | Expected behavior                                                                                                        |
| -------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Gallery card   | Shared thumbnail, prominent filename, and a muted line for file type and size when available.                            |
| List row       | Same fields and file actions in a compact row.                                                                           |
| Status pill    | Words and an icon when helpful. Use labels such as **Ready**, **Setting up**, or **Needs attention**.                    |
| Options        | A collapsed disclosure for settings most people can leave at their defaults.                                             |
| Details        | A disclosure for paths, providers, versions, full excerpts, and diagnostics.                                             |
| Progress       | A plain-language activity, measured progress or a clear waiting state, and guidance about whether browsing can continue. |
| Result summary | Actual counts and access to reasons for skipped or failed items.                                                         |
| Empty state    | A brief explanation and the next action when one is available.                                                           |
| Dialog         | A title, keyboard focus contained while modal, Escape to close where appropriate, and focus returned to the trigger.     |

Use the existing styles in `src/renderer/src/index.css` and the spacing, heading sizes, and grid behavior already used by the reference views. Use `--font-sans` for the main interface, the existing `--radius-sm` through `--radius-xl` scale, and theme tokens such as `--bg-card`, `--text-main`, `--text-muted`, `--border-subtle`, and `--focus-ring`. Use the existing Lucide icon set and button styles. Check both themes when adding a visual state.

## 5. Writing and vocabulary

Write short sentences in active voice. Use sentence case, familiar verbs, and the same name in navigation, headings, and buttons. Use KB, MB, and GB where file size helps. Keep providers, model names, timings, and scores in diagnostics.

| User-facing label            | Technical language for diagnostics         |
| ---------------------------- | ------------------------------------------ |
| Search                       | Unified Search, query, retrieval           |
| Best matches                 | Similarity score, relevance, percent match |
| Search inside documents      | Embeddings, indexing, BGE                  |
| Search photos by description | CLIP, vector space                         |
| Read text in scanned pages   | OCR                                        |
| One-time setup download      | Model weights and provider names           |
| Review duplicates            | Duplicates                                 |
| Bursts & similar photos      | Similarity, perceptual hash                |
| Items in your library        | Catalog counts                             |

Use **Review duplicates**, **Exact duplicates**, and **Bursts & similar photos** consistently wherever those views or sections are named. Describe privacy at the point of the decision. For on-device search setup, say **Your files stay on this computer**. Describe the destination separately when the user chooses a cloud backup.

## Navigation rules

- Primary navigation has two calm groups plus bottom Settings:
  - **Primary**: Home, Photos, People & Pets, Documents
  - **Secondary**: Favorites, Albums (backed by the existing collections database)
  - **Bottom**: Settings (housing Backup & Restore, connected folders, feature readiness, privacy, and Advanced)
- Secondary utilities such as **Browse all files** live in the App `…` menu and Settings rather than competing with Home search. Cleanup workflows (**Review exact duplicates**, **Review bursts and similar photos**) remain accessible from the applicable screen menu and Settings with a clear **Back** action restoring the originating view and focus.
- Actions on items ("find similar", "add to Favorites", "add to Album") live on the item (viewer or `…` menu) and show results in the standard Gallery.
- A sidebar label must match the page it opens. If you change one, change the other and report it.
- See [Consumer Experience Guidelines](consumer-experience-guidelines.md) for the complete Stage 4C+ usability standard.

## 6. Setup, downloads, and long jobs

- Explain the benefit, privacy effect, and combined approximate download size before the user starts setup. Download files only after the user chooses setup.
- Acknowledge an action immediately. Keep browsing available when work can continue in the background and tell the user when they can keep using the app.
- Use measured progress, such as files completed out of a known total. Use a waiting state when the total is unknown. Give time estimates only when based on measured work.
- Preserve completed work on interruption and offer one clear **Retry** or **Resume** action. Report partial success accurately and show why files were skipped.
- Collapse successful setup. When setup or preparation changes in one view, refresh the applicable capability and results in other views, including an open search.

## 7. Search and results

- Keep search in the library. Reuse the browsing Gallery and List, thumbnails, filename and metadata styling, and open or preview actions. Gallery is the first-use default. Respect the user's view choice where browsing already supports one.
- Match the search hint to the capability. Use **Search by filename** for filename-only search. Use copy such as **Search names and words inside documents** when both are available. Explain what optional setup adds, what photo filters already do, and that reading words in scanned pages covers text.
- Use one heading such as **59 results for “staircase”**. Count each file once when it matches by name and contents. Use the total only when it is accurate across all results. Use **Showing 20 matches for “staircase”** when only the displayed count is known. Keep the library total separate.
- Show best matches first within each available file type. A **Best match** label is optional and should mean something observable. Keep numeric scores, model information, timing, and ranking explanations out of the default view.
- When photos and documents both match, show a Photos section followed by Documents. When a single type matches, show its results directly. Keep setup, loading, and recovery help compact and available when applicable.
- Show about 12 to 20 results initially and offer **Show more** when additional results are available. Keep the current results visible when appending more. Preserve ordering, focus, and the selected view.
- For a document match, use up to two lines of readable text when an excerpt is available. Highlight exact matching words when they appear. A match by meaning can have an excerpt without a literal highlight. Put the full excerpt in the item preview or **Details**.
- Keep **Filters** collapsed by default. Put any file-type scope there unless the current library view already supplies it. Show controls relevant to the chosen scope and keep the sidebar as the primary navigation.
- Preserve usable filename matching during optional content setup or when content search needs attention. Give people the setup action inline without hiding results they can already use.

## 8. Adding files and folders

- Keep the folders already selected. Make **Add more folders** clear and show what will be scanned.
- Before scanning, say what people can find immediately and offer optional content search. If selected, begin search preparation after the scan and show when it starts.
- After a scan completes, show one completion card (`Your library is ready to browse`) with verified item/folder counts, independent photo and document search readiness, **Continue to library** as the primary action, and **Add folders** as a secondary action (putting skipped counts/reasons, scan metrics, and diagnostics behind **Details**). Do not repeat sidebar destination links on this card.
- Within document content setup, offer **Read text in scanned pages** as the recommended default in **Options**. Explain in one line what it adds.

## 9. Similar photos, duplicate files, and backup

- Name what is being reviewed, such as **12 groups of similar photos**. Keep originals easy to identify and label them.
- Name the real effect of each action, such as **Move to Trash** or **Keep both**, when that behavior is supported. Explain the impact and whether a destructive action can be undone.
- In Backup & Restore, show the destination, progress, and verification status in words. Make it easy to open a recovered copy or return to Photos after completion.

## 10. UI review

Check a clean first run, a returning library, empty results, progress, partial success, failure, interruption, and recovery as applicable. Verify that counts, actions, and statuses match real behavior.

- Check keyboard navigation, visible focus, clear control names, and focus restoration. Announce important status changes without moving focus or repeatedly announcing intermediate updates.
- Check light and dark themes, normal and narrow windows, and larger text. Keep long filenames readable and controls discoverable.
- Check that the first results are easy to reach, filters work from the keyboard, and **Show more** keeps previously displayed results and focus usable.
- For a search change, exercise filename-only, content, mixed-type, single-type, no-match, and partial-setup scenarios. Confirm that returning from another view or completing setup refreshes the same search.
