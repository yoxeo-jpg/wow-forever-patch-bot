
import { FETCH_TIMEOUT_MS, USER_AGENT, WOW_ICON_URL } from './config.js';
import { truncateText } from './html.js';

const DISCORD_MESSAGE_LIMIT = 2000;

function cleanText(text) {
  return String(text || '')
    .replace(/\*\*/g, '')
    .replace(/\*/g, '')
    .replace(/\r/g, '')
    .trim();
}

function formatItem(item) {
  const lines = [];
  lines.push(`⚔️ ${cleanText(item.title)}`);

  if (item.dateLabel) {
    lines.push(`Datum: ${cleanText(item.dateLabel)}`);
  }

  if (item.categories?.length) {
    lines.push(`Bereiche: ${item.categories.map(cleanText).join(', ')}`);
  }

  if (item.intro) {
    lines.push('');
    lines.push(cleanText(item.intro));
  }

  if (item.highlights?.length) {
    lines.push('');
    lines.push('Wichtige Änderungen:');

    for (const bullet of item.highlights) {
      lines.push(`• ${cleanText(bullet)}`);
    }

    const remaining = Math.max(
      0,
      (item.totalChanges || 0) - item.highlights.length
    );

    if (remaining > 0) {
      lines.push(`• Außerdem ${remaining} weitere Änderungen.`);
    }
  }

  return lines.join('\n');
}

function splitIntoMessages(text) {
  const messages = [];
  let current = '';

  for (const line of text.split('\n')) {
    if (line.length > DISCORD_MESSAGE_LIMIT) {
      if (current) messages.push(current);
      current = '';
      for (
        let i = 0;
        i < line.length;
        i += DISCORD_MESSAGE_LIMIT
      ) {
        messages.push(line.slice(i, i + DISCORD_MESSAGE_LIMIT));
      }
      continue;
    }

    const next = current ? `${current}\n${line}` : line;

    if (next.length > DISCORD_MESSAGE_LIMIT) {
      if (current) messages.push(current);
      current = line;
    } else {
      current = next;
    }
  }

  if (current) messages.push(current);
  return messages;
}

export function buildDiscordPayload(item, { mention = '' } = {}) {
  const content = formatItem(item);
  return {
    username: 'WoW: Forever Patch Notes',
    avatar_url: WOW_ICON_URL,
    content: truncateText(content, DISCORD_MESSAGE_LIMIT),
    ...(mention.trim() ? { allowed_mentions: { parse: ['roles', 'users'] } } : {}),
    ...(mention.trim() ? { content: `${mention.trim()}\n${truncateText(content, DISCORD_MESSAGE_LIMIT - mention.trim().length - 1)}` } : {}),
  };
}

export function buildDailyDigestPayloads(items, { mention = '', date = new Date() } = {}) {
  if (!items?.length) return [];

  const dateLabel = new Intl.DateTimeFormat('de-DE', {
    timeZone: 'Europe/Berlin',
    dateStyle: 'long',
  }).format(date);

  const sections = [
    `⚔️ WoW: Forever – Täglicher Hotfix-Bericht`,
    `📅 ${dateLabel}`,
    '',
    `Heute gibt es ${items.length} neue Blizzard-Meldung(en):`,
    '',
    ...items.map(formatItem),
  ];

  const messages = splitIntoMessages(sections.join('\n'));
  return messages.map((content, index) => ({
    username: 'WoW: Forever Patch Notes',
    avatar_url: WOW_ICON_URL,
    content: `${index === 0 && mention.trim() ? `${mention.trim()}\n` : ''}${content}`.slice(0, DISCORD_MESSAGE_LIMIT),
    ...(index === 0 && mention.trim()
      ? { allowed_mentions: { parse: ['roles', 'users'] } }
      : {}),
  }));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function sendDiscordWebhook(webhookUrl, payload, maxAttempts = 3) {
  if (
    !webhookUrl ||
    !/^https:\/\/(?:discord\.com|discordapp\.com)\/api\/webhooks\//i.test(webhookUrl)
  ) {
    throw new Error(
      'Invalid or missing DISCORD_WEBHOOK_URL. Expected https://discord.com/api/webhooks/...'
    );
  }

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

    try {
      const res = await fetch(webhookUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': USER_AGENT,
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });

      if (res.ok) return;

      const body = await res.text().catch(() => '');

      if (res.status === 429 && attempt < maxAttempts) {
        let retryMs = 2000;
        try {
          const data = JSON.parse(body);
          if (typeof data.retry_after === 'number') {
            retryMs = Math.ceil(data.retry_after * 1000) + 250;
          }
        } catch {
          // Standard retry delay
        }

        await sleep(retryMs);
        continue;
      }

      if (res.status >= 500 && attempt < maxAttempts) {
        await sleep(attempt * 1500);
        continue;
      }

      throw new Error(
        `Discord webhook failed with HTTP ${res.status}: ${body.slice(0, 300)}`
      );
    } finally {
      clearTimeout(timer);
    }
  }
}
