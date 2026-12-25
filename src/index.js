
import fs from 'node:fs/promises';
import path from 'node:path';
import { fetchBlizzardForumUpdates } from './blizzardForums.js';
import { ROOT_DIR } from './config.js';
import {
  buildDiscordPayload,
  buildDailyDigestPayloads,
  sendDiscordWebhook,
} from './discord.js';
import {
  addToPendingDigest,
  isForumPostUnseen,
  loadState,
  recordForumPostSeen,
  saveState,
} from './state.js';

async function loadDotEnv() {
  const envPath = path.join(ROOT_DIR, '.env');

  try {
    const raw = await fs.readFile(envPath, 'utf8');

    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;

      const eq = trimmed.indexOf('=');
      if (eq === -1) continue;

      const key = trimmed.slice(0, eq).trim();
      let val = trimmed.slice(eq + 1).trim();

      if (
        (val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))
      ) {
        val = val.slice(1, -1);
      }

      if (!(key in process.env)) {
        process.env[key] = val;
      }
    }
  } catch (err) {
    if (err.code !== 'ENOENT') {
      console.warn(`[env] Could not read .env: ${err.message}`);
    }
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseFlags(argv) {
  const args = new Set(argv.slice(2));

  return {
    dryRun: args.has('--dry-run'),
    seedOnly: args.has('--seed'),
    testLatest: args.has('--test-latest'),
  };
}

function getBerlinDateAndHour() {
  const now = new Date();

  const dateParts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Berlin',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);

  const date = `${dateParts.find((p) => p.type === 'year').value}-${dateParts.find((p) => p.type === 'month').value}-${dateParts.find((p) => p.type === 'day').value}`;

  const hour = Number(
    new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Europe/Berlin',
      hour: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(now)
      .find((p) => p.type === 'hour').value
  );

  return { date, hour };
}

function printPreview(payload) {
  console.log('\n============================================================');
  console.log(payload.content);
  console.log('============================================================');
}

async function main() {
  await loadDotEnv();

  const flags = parseFlags(process.argv);
  const webhookUrl = (process.env.DISCORD_WEBHOOK_URL || '').trim();
  const mention = (process.env.DISCORD_MENTION || '').trim();
  const postLatestOnInit =
    String(process.env.POST_LATEST_ON_INIT || '').toLowerCase() === 'true';

  const state = await loadState();

  const knownForumPostIds =
    flags.testLatest || flags.dryRun
      ? new Set()
      : new Set(Object.keys(state.seenForumPosts));

  console.log(
    `[Tracker] Checking Blizzard Forums Blue Posts... (mode: ${
      flags.dryRun
        ? 'dry-run'
        : flags.seedOnly
          ? 'seed'
          : flags.testLatest
            ? 'test-latest'
            : 'scheduled'
    })`
  );

  const forums = await fetchBlizzardForumUpdates(knownForumPostIds);
  const substantiveForums = forums.filter((p) => !p.skippedChatter);
  const chatterForums = forums.filter((p) => p.skippedChatter);

  console.log(
    `[Tracker] Found ${substantiveForums.length} substantive Blue Post(s) (${chatterForums.length} minor reply skipped).`
  );

  // Test mode: send the newest post as ordinary Discord text.
  if (flags.testLatest) {
    const sorted = [...substantiveForums].sort(
      (a, b) =>
        new Date(b.publishedAt).getTime() -
        new Date(a.publishedAt).getTime()
    );

    if (sorted.length === 0) {
      console.log('[Tracker] No WoW: Forever Blue Posts found to test.');
      return;
    }

    const latest = sorted[0];
    const payload = buildDiscordPayload(latest, { mention });
    printPreview(payload);

    if (!webhookUrl) {
      throw new Error('Set DISCORD_WEBHOOK_URL to run --test-latest.');
    }

    await sendDiscordWebhook(webhookUrl, payload);
    console.log(`[Tracker] Sent test post to Discord: "${latest.title}"`);
    return;
  }

  // First run: remember existing posts without sending old history.
  if (flags.seedOnly || (!state.initialized && !flags.dryRun)) {
    const sorted = [...substantiveForums].sort(
      (a, b) =>
        new Date(b.publishedAt).getTime() -
        new Date(a.publishedAt).getTime()
    );

    for (const item of substantiveForums) {
      recordForumPostSeen(item, state);
    }

    for (const chatter of chatterForums) {
      recordForumPostSeen(chatter, state);
    }

    state.initialized = true;

    if (postLatestOnInit && sorted.length > 0 && webhookUrl && !flags.seedOnly) {
      const payload = buildDiscordPayload(sorted[0], { mention });
      await sendDiscordWebhook(webhookUrl, payload);
      console.log(`[Tracker] Posted latest Blue Post: "${sorted[0].title}"`);
    } else {
      console.log(
        `[Tracker] Initialized state with ${substantiveForums.length} Blue Post(s). No historical digest sent.`
      );
    }

    await saveState(state);
    return;
  }

  // Collect new posts; do not send them immediately.
  let stateChanged = false;

  for (const chatter of chatterForums) {
    if (isForumPostUnseen(chatter, state)) {
      recordForumPostSeen(chatter, state);
      stateChanged = true;
    }
  }

  const toCollect = substantiveForums
    .filter((item) => isForumPostUnseen(item, state))
    .sort(
      (a, b) =>
        new Date(a.publishedAt).getTime() -
        new Date(b.publishedAt).getTime()
    );

  for (const item of toCollect) {
    addToPendingDigest(item, state);
    recordForumPostSeen(item, state);
    stateChanged = true;
    console.log(`[Tracker] Added to daily digest: "${item.title}"`);
  }

  // Save the queue before attempting Discord delivery.
  if (!flags.dryRun && stateChanged) {
    await saveState(state);
  }

  if (flags.dryRun) {
    console.log(`[Tracker] Dry run: ${toCollect.length} new post(s) would be collected.`);
    return;
  }

  // Send once per Berlin calendar day, on the first scheduled run at/after 18:00.
  const { date, hour } = getBerlinDateAndHour();

  if (hour < 18 || state.lastDigestDate === date) {
    console.log(
      `[Tracker] Digest not due yet. Berlin time hour=${hour}; queued=${state.pendingDigest.length}.`
    );
    return;
  }

  if (state.pendingDigest.length === 0) {
    state.lastDigestDate = date;
    await saveState(state);
    console.log('[Tracker] No new changes today. No Discord message sent.');
    return;
  }

  if (!webhookUrl) {
    throw new Error('DISCORD_WEBHOOK_URL is not set.');
  }

  const payloads = buildDailyDigestPayloads(state.pendingDigest, {
    mention,
    date: new Date(),
  });

  console.log(
    `[Tracker] Sending daily digest with ${state.pendingDigest.length} update(s) in ${payloads.length} message(s).`
  );

  for (let i = 0; i < payloads.length; i += 1) {
    printPreview(payloads[i]);
    await sendDiscordWebhook(webhookUrl, payloads[i]);

    if (i < payloads.length - 1) {
      await sleep(1200);
    }
  }

  state.pendingDigest = [];
  state.lastDigestDate = date;
  await saveState(state);

  console.log('[Tracker] Daily digest sent successfully.');
}

main().catch((err) => {
  console.error('[Tracker] Fatal error:', err.message || err);
  process.exitCode = 1;
});
