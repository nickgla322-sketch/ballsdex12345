const { AuditLogEvent } = require('discord.js');
const DeletedMessageSnapshot = require('../models/deletedMessageSnapshot');

const SOURCE_CHANNEL_ID = '1374495620659675208';
const LOG_CHANNEL_ID = '1374495867691597976';
const ALERT_USER_ID = '764493955860529204';

function snapshotData(message) {
  return {
    messageId: message.id,
    channelId: message.channelId,
    guildId: message.guildId || null,
    authorId: message.author?.id || message.authorId || 'unknown',
    authorTag: message.author?.tag || message.author?.username || 'Unknown user',
    content: message.content || '',
    attachments: [...(message.attachments?.values?.() || [])].map(a => ({
      name: a.name || 'attachment',
      url: a.url,
      contentType: a.contentType || null,
      size: a.size || null
    })),
    embeds: (message.embeds || []).map(e => {
      try { return e.toJSON(); } catch { return {}; }
    }),
    createdAt: message.createdAt || new Date()
  };
}

async function saveMessage(message) {
  if (!message || message.channelId !== SOURCE_CHANNEL_ID || message.author?.bot) return;
  try {
    await DeletedMessageSnapshot.updateOne(
      { messageId: message.id },
      { $set: snapshotData(message) },
      { upsert: true }
    );
  } catch (error) {
    console.error('Failed to save deleted-message snapshot:', error);
  }
}

async function backfillChannel(client) {
  try {
    const channel = await client.channels.fetch(SOURCE_CHANNEL_ID);
    if (!channel?.isTextBased() || !channel.messages) {
      console.error('Deleted-message backfill: source channel is unavailable or not a text channel.');
      return;
    }

    let before;
    let scanned = 0;
    while (true) {
      const batch = await channel.messages.fetch({ limit: 100, ...(before ? { before } : {}) });
      if (!batch.size) break;

      const operations = [...batch.values()]
        .filter(message => !message.author?.bot)
        .map(message => ({
          updateOne: {
            filter: { messageId: message.id },
            update: { $setOnInsert: snapshotData(message) },
            upsert: true
          }
        }));

      if (operations.length) {
        await DeletedMessageSnapshot.bulkWrite(operations, { ordered: false });
      }

      scanned += batch.size;
      before = batch.last().id;
      if (batch.size < 100) break;
    }
    console.log(`Deleted-message history backfill complete. Scanned ${scanned} messages.`);
  } catch (error) {
    console.error('Deleted-message history backfill failed:', error);
  }
}

async function findDeleter(message) {
  if (!message.guild) return null;

  // Audit logs identify moderator deletions, but not ordinary self-deletions.
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const logs = await message.guild.fetchAuditLogs({
        type: AuditLogEvent.MessageDelete,
        limit: 10
      });
      const now = Date.now();
      const match = logs.entries.find(entry => {
        const channelId = entry.extra?.channel?.id;
        const targetId = entry.targetId || entry.target?.id;
        const age = Math.abs(now - entry.createdTimestamp);
        return channelId === message.channelId
          && targetId === message.author?.id
          && age <= 10_000;
      });
      if (match) return match.executor || null;
    } catch (error) {
      if (attempt === 2) console.error('Could not read message-deletion audit logs:', error);
    }
    if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 1000));
  }
  return null;
}

function splitText(value, max = 1700) {
  const text = value || '[No text content]';
  const chunks = [];
  for (let i = 0; i < text.length; i += max) chunks.push(text.slice(i, i + max));
  return chunks;
}

async function logDeletedMessage(message, client) {
  if (!message || message.channelId !== SOURCE_CHANNEL_ID) return;

  try {
    let saved = await DeletedMessageSnapshot.findOne({ messageId: message.id }).lean();

    if (!saved && !message.partial && message.author) {
      await saveMessage(message);
      saved = await DeletedMessageSnapshot.findOne({ messageId: message.id }).lean();
    }

    const authorId = saved?.authorId || message.author?.id || null;
    const authorTag = saved?.authorTag || message.author?.tag || 'Unknown user';
    const deleter = await findDeleter(message);
    const logChannel = await client.channels.fetch(LOG_CHANNEL_ID);

    if (!logChannel?.isTextBased()) {
      console.error('Deleted-message log channel is unavailable.');
      return;
    }

    const mentions = [...new Set([deleter?.id, authorId, ALERT_USER_ID].filter(Boolean))];
    const mentionText = mentions.map(id => `<@${id}>`).join(' ');
    const deleterText = deleter
      ? `<@${deleter.id}> (${deleter.tag || deleter.username})`
      : 'Unknown (Discord did not provide a matching moderation audit-log entry)';
    const authorText = authorId ? `<@${authorId}> (${authorTag})` : authorTag;

    const lines = [
      '**RESULTS DELETED**',
      mentionText,
      `**Deleted by:** ${deleterText}`,
      `**Posted by:** ${authorText}`,
      `**Channel:** <#${SOURCE_CHANNEL_ID}>`,
      `**Message ID:** ${message.id}`,
      '**Original message:**',
      ...splitText(saved?.content ?? message.content ?? '')
    ];

    for (const attachment of saved?.attachments || []) {
      lines.push(`**Attachment:** ${attachment.name || 'file'} - ${attachment.url}`);
    }
    for (const embed of saved?.embeds || []) {
      const embedText = [
        embed.title, embed.description, embed.url,
        ...(embed.fields || []).flatMap(field => [field.name, field.value])
      ].filter(Boolean).join('\n');
      if (embedText) lines.push(`**Embedded content:**\n${embedText}`);
    }

    let first = true;
    let buffer = '';
    for (const line of lines) {
      for (const piece of splitText(line, 1700)) {
        if ((buffer + (buffer ? '\n' : '') + piece).length > 1850) {
          await logChannel.send({
            content: buffer,
            ...(first ? { allowedMentions: { users: mentions } } : { allowedMentions: { parse: [] } })
          });
          first = false;
          buffer = '';
        }
        buffer += (buffer ? '\n' : '') + piece;
      }
    }
    if (buffer) {
      await logChannel.send({
        content: buffer,
        ...(first ? { allowedMentions: { users: mentions } } : { allowedMentions: { parse: [] } })
      });
    }
  } catch (error) {
    console.error('Failed to log deleted message:', error);
  }
}

module.exports = { saveMessage, backfillChannel, logDeletedMessage };
