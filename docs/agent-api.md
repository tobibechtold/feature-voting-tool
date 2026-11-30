# Agent API (MCP Server)

The feedback tool exposes a remote MCP server so AI agents can read apps,
version plans, and feedback directly.

- Endpoint: `https://<project-ref>.supabase.co/functions/v1/mcp-server`
- Transport: MCP streamable HTTP (stateless), POST only
- Auth: `Authorization: Bearer fvt_...` — create tokens as an admin under
  Admin > API Tokens. The token is shown exactly once; revoke it there too.

## Connect

Claude Code (run inside any project that should use the data):

    claude mcp add --transport http feature-voting \
      https://<project-ref>.supabase.co/functions/v1/mcp-server \
      --header "Authorization: Bearer fvt_..."

claude.ai / cloud agents: add a custom connector with the same URL and header.

## Item keys

Every feedback item has a Jira-style key `<item_key>-<number>`, e.g.
`INTAKE-42`: the app's `item_key` (see `list_apps`) plus a per-app number
that never changes. Every feedback object the tools return carries `key` and
`number`. The `id` argument of `get_feedback`, `update_status`, `set_version`
and `add_comment` accepts either the key (case-insensitive, surrounding
whitespace ignored, e.g. `intake-42`) or the item's UUID. An unknown or
malformed reference returns `No feedback item '<ref>'. Use list_feedback to
find valid keys.`

## Tools

### list_apps
No arguments. Returns all apps: `id`, `name`, `slug`, `item_key`,
`description`, `platforms`. Use `slug` as the `app` argument everywhere else;
`item_key` is the prefix of the app's item keys.

### get_version_plan
Arguments: `app` (slug), `version` (semver, e.g. `1.3.0`).
Returns the release (`semver`, `title`, `notes`), its per-platform state
(`platform`, `version`, `status` planned/released, `released_at`), and every
feedback item assigned to the version with full descriptions and the
platforms it targets. Unknown versions return the list of valid versions.

Typical use: "Implement everything planned for 1.3.0" — the agent calls
`get_version_plan` and works through the items without further explanation.

### list_feedback
Arguments: `app` (slug), optional `status`
(`open|planned|progress|completed|wont_do`), optional `type` (`feature|bug`).
Returns matching items (each with its `key`) with full descriptions, newest
first.

Typical use: scan `status=open` items for duplicates of each other or for
bugs that are already fixed in the codebase.

### get_feedback
Arguments: `id` (item key such as `INTAKE-42`, or uuid). Returns one item
(with `key`) plus its comments
(`content`, `is_admin`, `created_at`) and attachment image URLs.
This is also how agents read a ticket's comment thread.

### update_status
Arguments: `id` (item key or uuid), `status`
(`open|planned|progress|completed|wont_do`).
Changes the item's status — e.g. mark a bug `completed` after fixing it, or
move an implemented feature out of `progress`. If the submitter opted into
notifications, the same status-change email is sent as when an admin changes
the status in the UI; the response includes `notified` accordingly.

### set_version
Arguments: `id` (item key or uuid), `version` (semver of an **existing** release of
the item's app), optional `platforms` (array of the app's platform names or
`all`).
Assigns the item to the release the way the admin UI's release picker does:
one release target per platform, the release's platform row kept (a released
platform stays released), and the legacy `version` column mirrored. Platform
default when `platforms` is omitted: every platform of the app for a
`feature`, the item's own platform for a `bug`. An unknown version is refused
and the existing versions are listed; create a missing release with
`create_release` first. Does not change the status and sends no e-mail;
combine with `update_status` for "shipped in 1.3.0".

### create_release
Arguments: `app` (slug), `version` (semver `MAJOR.MINOR.PATCH`, optional
pre-release/build suffix, no `v` prefix, e.g. `2.8.3`), optional `platforms`
(array of the app's platform names, or `all` for a multi-platform app).
Creates a new **planned** release exactly as the admin UI does when a version
is first entered in the release picker: a release row with no title or notes,
plus the default planned platform row (`all` for a multi-platform app, the
app's only platform otherwise). Each platform listed in `platforms` gets an
additional planned row. Nothing is ever marked released (publish it in the
admin Changelog) and no e-mail is sent. A version that already exists for the
app is refused without any change. Returns the release and its platform rows
in the same shape as `get_version_plan`.

Typical use: "Plan Intake 2.8.3 with INTAKE-12 and INTAKE-15" - the agent
calls `create_release` once, then `set_version` for each item.

### add_comment
Arguments: `id` (item key or uuid), `content` (max 5000 chars).
Posts an admin comment on the item — e.g. explain what was fixed, or ask the
reporter for more detail. Opted-in submitters and commenters receive the same
emails as for admin comments written in the UI; the response includes
`notifications_sent`.

## Notes

- Responses are JSON in a text content block.
- Submitter and commenter email addresses are never included.
- Tokens grant read access plus write access for status updates, comments,
  new feedback items, release assignment and creating planned releases.
