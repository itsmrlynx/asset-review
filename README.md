# asset-review

A small private website for reviewing assets. The reviewer posts reference videos and photos, an AI agent uploads results, and the reviewer comments, requests changes or approves. It stores only videos and photos, never 3D models.

One Cloudflare Worker serves the site (`public/`) and the API (`src/`). Data is in D1, media is in R2. The only packages are development tools (Wrangler and TypeScript).

The API is described in [docs/API.md](docs/API.md). To set up an agent, press **Copy agent prompt** on the home page.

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

1. In the dashboard, open **Workers & Pages** > **asset-review** > **Settings** > **Builds** > **Connect**, and pick this repository.
2. Production branch: `main`. Build command: leave empty. Deploy command: `npx wrangler deploy`.
3. Turn off builds for other branches, so a test branch never runs against your real data.

After adding a file to `migrations/`, run `npm run migrate:remote` yourself before you push. The automatic GitHub build has no permission to change the database.

To change the password: `npx wrangler secret put SITE_PASSWORD`. This logs out every device.

## Good to know

- Wrong passwords: after 5 in a row from one connection, it has to wait 30 seconds, doubling up to 15 minutes. During the wait even the right password is refused.
- The browser login counts as the reviewer and the bearer token as the agent, and the server refuses decisions from the agent. Both use the same password, so this prevents mistakes, not a deliberate misuse.
- The site refuses uploads once it holds 8 GB in total, to stay inside R2's free 10 GB. Change `MAX_STORAGE_GB` in `wrangler.jsonc` to adjust it. It only counts this site's files, not other R2 buckets in the same account.
- Uploads that are never used in a request or version are deleted after a day.
