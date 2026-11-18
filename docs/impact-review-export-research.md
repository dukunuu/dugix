# Attribution metadata for an impact review

Checked 2026-11-12 against first-party documentation. No workspace content or
credentials were accessed. This is an export/data-format investigation, not an
implemented importer.

## Notion

Notion supports page exports as Markdown/HTML and full-page database exports as
CSV with Markdown files for subpages. Workspace restrictions still apply. The
export guide does not promise that every page's built-in creator/editor metadata
or complete revision history survives these formats. Verify the actual export
rather than inferring author or original timestamps from downloaded files. [1]

The authorized Notion API Page object explicitly includes `created_by`,
`created_time`, `last_edited_by`, and `last_edited_time`. Creator/editor values
are partial user objects with IDs, not necessarily display names. These fields
do not describe every contributor or the full history of edits. Page metadata
and page body retrieval are distinct operations. [2]

For an evidence bundle, preserve original page URLs and any available author,
owner, date and project properties alongside the exported content. Mark missing
metadata as unknown, not inferred authorship. A page's creator may have created
only the initial shell, and its last editor is not necessarily its principal
author. Those are interpretation cautions, not additional API guarantees.

## Slack

Slack JSON exports include message `user`, `text`, and `ts` values. `users.json`
(or `org_users.json` for Enterprise organization exports) maps user IDs; channel
reference files supply conversation metadata. Edit records depend on the export
options and retention. Exported files may be links rather than included bytes. [3]

Workspace/organization exports require the relevant owner/admin/export role;
ordinary membership should not be assumed sufficient. Coverage of private
channels, DMs, and single-user conversations depends on plan and authorization.
Retention can make historical evidence unavailable. [3][4]

An alternative for a small review is to collect permitted messages manually,
keeping sender, date, channel, thread context, and original permalink. Do not
collect unrelated conversations merely because an export contains them.

## Recommended evidence shape

`date | project | contribution | outcome | source URL | creator/sender |
collaborators | attribution caveats`

Authorship metadata is supporting evidence, not proof of business impact. Link
it to observable outcomes, delivery records, peer feedback, or measured changes.
Approved export access also does not automatically authorize uploading company
data to an external model provider; follow the applicable data-handling rules.

## Sources

1. Notion export guide: https://www.notion.com/help/export-your-content
2. Notion Page object: https://developers.notion.com/reference/page
3. Slack export format: https://slack.com/help/articles/220556107-How-to-read-Slack-data-exports
4. Slack export permissions: https://slack.com/help/articles/201658943-Export-your-workspace-data
