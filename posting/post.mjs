#!/usr/bin/env node
/**
 * Atikova autoposter — Zernio API v2
 * -------------------------------------------------
 * Reads   : posting/posts/queue.json   (content queue, 10 impact sectors)
 *           posting/state.json         (what has already been published)
 *           posting/config.json        (cadence + target accounts)
 * Sends   : POST https://api.zernio.com/v2/posts
 *
 * Usage:
 *   ZERNIO_API_KEY=sk_... node posting/post.mjs --dry-run     # show what would go out
 *   ZERNIO_API_KEY=sk_... node posting/post.mjs --draft       # save as draft in Zernio (no publish)
 *   ZERNIO_API_KEY=sk_... node posting/post.mjs --publish     # actually publish
 *
 * Safety:
 *   - exits 0 (green) if no API key is configured, so the scheduled workflow
 *     does not spam failures before the secret is set.
 *   - refuses to publish the same post twice (state.json is the source of truth).
 *   - never hardcodes a key; only reads ZERNIO_API_KEY.
 */

import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const API = "https://api.zernio.com/v2";
const KEY = process.env.ZERNIO_API_KEY || "";

const args = new Set(process.argv.slice(2));
const MODE = args.has("--publish") ? "publish" : args.has("--draft") ? "draft" : "dry-run";

const config = JSON.parse(readFileSync(join(HERE, "config.json"), "utf8"));
const queue = JSON.parse(readFileSync(join(HERE, "posts", "queue.json"), "utf8"));
const statePath = join(HERE, "state.json");
const state = existsSync(statePath)
  ? JSON.parse(readFileSync(statePath, "utf8"))
  : { published: [], lastRun: null };

function log(...a) {
  console.log(new Date().toISOString(), ...a);
}

function targets() {
  return config.accounts.filter((a) => a.enabled && a.accountId);
}

/** Next post that has not gone to any still-open platform iteration. */
function nextPost() {
  const done = new Set(state.published.map((p) => p.postId));
  return queue.find((p) => !done.has(p.id)) || null;
}

function body(post, platform, account, lang) {
  const text = post[lang] || post.en;
  const tags = (post.hashtags || []).join(" ");
  const content = `${text}\n\n${tags}`;
  const payload = {
    content,
    platforms: [{ platform: platform, accountId: account.accountId }],
  };
  if (MODE === "publish") payload.publishNow = true;
  else payload.isDraft = true;
  return payload;
}

async function send(payload, idempotencyKey) {
  const res = await fetch(`${API}/posts`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${KEY}`,
      "Content-Type": "application/json",
      "Idempotency-Key": idempotencyKey,
    },
    body: JSON.stringify(payload),
  });
  const json = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, json };
}

async function main() {
  if (!KEY) {
    log("ZERNIO_API_KEY is not set — nothing to do. Add it as a repository secret.");
    return;
  }
  const t = targets();
  if (!t.length) {
    log("No enabled account in config.json — nothing to do.");
    return;
  }

  const post = nextPost();
  if (!post) {
    log("Queue exhausted. Add more content to posting/posts/queue.json.");
    return;
  }

  log(`mode=${MODE} post=${post.id} (${post.area})`);

  for (const account of t) {
    const lang = account.language || config.defaultLanguage || "en";
    const payload = body(post, account.platform, account, lang);

    if (MODE === "dry-run") {
      log(`--- would send to ${account.platform}/${account.accountId} (${lang}) ---`);
      console.log(payload.content);
      continue;
    }

    const idem = `${post.id}-${account.platform}`;
    const { ok, status, json } = await send(payload, idem);
    if (!ok) {
      log(`FAILED ${account.platform} ${status}: ${JSON.stringify(json).slice(0, 400)}`);
      process.exitCode = 1;
      continue;
    }
    const doc = json.post || json.data || json;
    log(`OK ${account.platform} id=${doc._id || doc.id} status=${doc.status}`);
    if (MODE === "publish") {
      state.published.push({
        postId: post.id,
        platform: account.platform,
        accountId: account.accountId,
        zernioId: doc._id || doc.id,
        at: new Date().toISOString(),
      });
    }
  }

  state.lastRun = new Date().toISOString();
  writeFileSync(statePath, JSON.stringify(state, null, 2) + "\n");
}

main().catch((e) => {
  console.error("fatal:", e.message);
  process.exit(1);
});
