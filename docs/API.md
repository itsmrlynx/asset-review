# API

Send `Authorization: Bearer <password>` with every call, including media downloads. Bodies and answers are JSON unless noted. Errors look like `{"error": "what went wrong"}`.

| Call | Who | What it does |
| --- | --- | --- |
| `GET /api/instructions` | both | The current instructions for the agent, as plain text |
| `GET /api/work` | both | Requests that need work, oldest first |
| `GET /api/requests/{id}` | both | One request |
| `GET /api/requests` | both | Short summaries, newest update first |
| `POST /api/uploads` | both | Upload one file |
| `POST /api/requests/{id}/versions` | both | Add the next version |
| `POST /api/requests/{id}/comments` | both | Add a comment |
| `GET /media/{id}` | both | Download a file, with range support |
| `POST /api/requests` | reviewer | Create a request |
| `POST /api/requests/{id}/status` | reviewer | Approve, request changes, reopen |
| `POST /api/login`, `POST /api/logout` | browser | Set or clear the login cookie |

"Reviewer" means logged in through the browser. A bearer token gets 403 there.

## A request

`GET /api/work` returns `{"work": [request, ...]}` with status `requested` or `changes_requested`.

```json
{
  "id": 1,
  "title": "Wooden crate",
  "notes": "Worn edges",
  "status": "changes_requested",
  "url": "https://SITE/requests/1",
  "created_at": "2026-01-01T10:00:00.000Z",
  "updated_at": "2026-01-02T10:00:00.000Z",
  "files_delete_at": null,
  "files_deleted_at": null,
  "references": [
    {
      "id": "UUID", "kind": "video", "type": "video/mp4", "size": 123456, "url": "https://SITE/media/UUID",
      "stills": [{ "id": "UUID", "kind": "photo", "type": "image/webp", "size": 1234, "url": "https://SITE/media/UUID", "time": 1.5 }]
    }
  ],
  "versions": [
    { "number": 1, "note": "First version", "created_at": "...", "media": [{ "id": "UUID", "kind": "video", "type": "video/mp4", "size": 123456, "url": "..." }] }
  ],
  "comments": [
    { "id": "UUID", "version": 1, "author": "reviewer", "text": "Darker wood", "media_id": "UUID", "time": 1.25, "created_at": "..." }
  ]
}
```

- `status` is `requested`, `ready`, `changes_requested` or `approved` (shown as "Finished").
- `files_delete_at` is when the files of an approved request will be deleted, `files_deleted_at` when that happened. Both can be `null`. Afterwards `references` and `media` are empty and the request cannot be reopened.
- `stills` are frames of a reference video, for agents that cannot watch video. `time` is in seconds.
- A comment's `time` and `media_id` are `null` unless it is pinned to a moment in a video.

## Upload a file

`POST /api/uploads` takes the raw file as the body (no form, no base64) and needs `Content-Length`. The type is detected from the content.

- Video: MP4 with H.264, at most 50 MB. Photo: WebP, JPG or PNG, at most 10 MB. (1 MB = 1,048,576 bytes.)
- Several photos can share one file, which saves storage writes: send them joined together with `?parts=1200,3400`, the size of each in bytes. At most 8 photos and 10 MB together. Returns `{"ids": [...]}` in the same order.
- Returns 201 with `{"id", "kind", "type", "size", "url"}`. Use the `id` within a day.
- 429: today's media limit is reached. It resets at midnight UTC, see `Retry-After`. Downloads can answer this too.
- 507: the site has reached its total storage limit (8 GB). 413: too large. 415: wrong type. 411: no `Content-Length`.

## Add a version

`POST /api/requests/{id}/versions` with `{"note": "What changed", "media": ["upload id"]}`. The note is required, with 1 to 10 uploads. The request becomes `ready`. Returns 201 with the full request.

409 means the request is approved and locked, or an upload is already used. So repeating a call that did succeed cannot create a duplicate.

## Comment

`POST /api/requests/{id}/comments` with `{"text": "..."}`. Optional: `version` (default: latest), `time` in seconds, and `media_id` (default: that version's first video).

## Create a request

`POST /api/requests` with `{"title", "notes", "references": [{"id": "upload id", "stills": [{"id": "upload id", "time": 1.5}]}]}`. Only the title is required.

## Decide

`POST /api/requests/{id}/status` with `{"action", "version", "comment"}`. `action` is `approve`, `request_changes` or `reopen`. `version` must be the latest one, so nobody approves something they have not seen. `comment` is optional: `{"text", "time", "media_id"}`. Requesting changes needs at least one comment on that version.

## For a script that starts agent runs later

Poll `GET /api/work` every few minutes and start a run when `work` is not empty. On 429, wait for the number of seconds in `Retry-After`.
