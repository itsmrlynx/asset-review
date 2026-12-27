# ass3treview

Live at https://ass3treview.itsmrlynx.workers.dev

A small private website for reviewing assets. The reviewer posts reference videos and photos, an AI agent uploads results, and the reviewer comments, requests changes or approves. It stores only videos and photos, never 3D models.

One Cloudflare Worker serves the site (`public/`) and the API (`src/`). Data is in D1, media is in R2. The only packages are development tools (Wrangler and TypeScript). `public/vendor/` holds [Mediabunny](https://mediabunny.dev) (MPL-2.0), which compresses videos in the browser and is loaded only when a video is added.

The API is described in [docs/API.md](docs/API.md). To set up an agent, press **Copy agent prompt** on the home page. That short prompt makes the agent read the full instructions from the site on every run, so after changing `src/instructions.ts` nobody has to copy it again.

## Import many requests at once

Press **Import zip** on the home page. Inside the zip, each folder is one request:

```
requests.zip
  Wooden crate/
    notes.txt        the notes (optional, .txt or .md)
    front.png        references: up to 10 MP4, WebP, JPG or PNG files
    spin.mp4
  Stone arch/
    notes.txt
  lantern.png        no folder: its own request, titled "lantern"
  lantern.txt        notes for lantern.png
```

You see a preview first. The browser unpacks the zip, so the usual photo shrinking, still frames and limits apply. At most 200 requests per zip.

**Copy planning prompt** on that page tells an AI agent how to plan assets and write such a zip.

## Run it locally

Needs Node.js 22 or newer.

```sh
npm install
cp .dev.vars.example .dev.vars   # then put your own password in .dev.vars
npm run setup                    # creates the local database
npm run dev                      # open http://localhost:8787
```

Local data stays in `.wrangler/`. Use Chrome or Firefox: Safari refuses the secure login cookie on `http://localhost`.

`npm test` runs the tests (needs ffmpeg) with separate throwaway data. `npm run check` checks the types.

## Put it on Cloudflare

Do this once, from this folder.

1. In the Cloudflare dashboard, open **R2** and turn it on. This goes through a checkout, even for the free tier.
2. Log in: `npx wrangler login`
3. Create the storage: `npx wrangler r2 bucket create asset-review-media`
4. Create the database: `npx wrangler d1 create asset-review`. If it offers to edit the config, say no. Copy the `database_id` it prints into `wrangler.jsonc`, in place of `REPLACE_WITH_D1_DATABASE_ID`. The ID is not a secret.
5. Create the tables: `npm run migrate:remote`
6. Put the password in a file that Git ignores, `.env.production`, as `SITE_PASSWORD="..."`. Use a long random one, for example from `openssl rand -base64 24`.
7. Deploy with it: `npx wrangler deploy --secrets-file .env.production`, then delete that file. Wrangler prints the site address.
8. Commit and push the `wrangler.jsonc` change.

Then deploy from GitHub on every push:

1. In the dashboard, open **Workers & Pages** > **ass3treview** > **Settings** > **Builds** > **Connect**, and pick this repository.
2. Production branch: `main`. Build command: leave empty. Deploy command: `npx wrangler deploy`.
3. Turn off builds for other branches, so a test branch never runs against your real data.

After adding a file to `migrations/`, run `npm run migrate:remote` yourself before you push. The automatic GitHub build has no permission to change the database.

To change the password: `npx wrangler secret put SITE_PASSWORD`. This logs out every device.

## Good to know

- Wrong passwords: after 5 in a row from one connection, it has to wait 30 seconds, doubling up to 15 minutes. During the wait even the right password is refused.
- The browser login counts as the reviewer and the bearer token as the agent, and the server refuses decisions from the agent. Both use the same password, so this prevents mistakes, not a deliberate misuse.
- To keep R2 free, the site stops itself at 8 GB of files in total, 25,000 writes a day and 250,000 reads a day. That stays below the free 10 GB, 1 million writes and 10 million reads a month. The limits are in `wrangler.jsonc`. They count only what this site does, not other R2 buckets, the dashboard or Wrangler.
- The videos and photos of a finished request are deleted 24 hours after approval, by a check that runs every hour. Title, notes and comments stay. Reopening in time cancels it. Change `DELETE_FILES_AFTER_HOURS` in `wrangler.jsonc` to adjust it, or set it to `""` to keep files.
- Uploads that are never used in a request or version are deleted after a day.
