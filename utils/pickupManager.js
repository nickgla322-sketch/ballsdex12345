const { ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelType, EmbedBuilder, MessageFlags, PermissionFlagsBits, StringSelectMenuBuilder } = require('discord.js');
const PickupQueue = require('../models/pickupQueue');
const { randomUUID } = require('crypto');

const CHANNEL_ID = '1374495582915264574';
const PING_ROLE_ID = '1374495301741580469';
const HIGH_RANK_ROLE_ID = '1561183666976202832';
const TEAM_SIZE = 4;
const TOTAL_PLAYERS = 8;
const PLAYERS_PER_POSITION = 2;
const QUEUE_TIMEOUT = 30 * 60 * 1000;
const HIGH_RANK_WAIT = 60 * 1000;
const HOST_LINK_WAIT = 60 * 1000;
const HIGH_RANK_HOST_LINK_WAIT = 30 * 60 * 1000;
const SESSION_TIMEOUT = 30 * 60 * 1000;
const POSITIONS = ['Attacker', 'Midfielder', 'Defender', 'GK'];

async function sendPinned(channel, payload) {
  const message = await channel.send(payload);
  await message.pin().catch(error => console.warn('[Pickup] Could not pin important message:', error.message));
  return message;
}

async function updateLiveVoteCounter(channel, messageId, counterLine) {
  if (!channel || !messageId) return;
  const prompt = await channel.messages.fetch(messageId).catch(() => null);
  if (!prompt) return;
  const lines = (prompt.content || '').split('\\n');
  const marker = lines.findIndex(line => line.startsWith('📊 **Live votes:**'));
  const formatted = '📊 **Live votes:** ' + counterLine;
  if (marker >= 0) lines[marker] = formatted;
  else lines.push('', formatted);
  await prompt.edit({ content: lines.join('\\n'), allowedMentions: { parse: [] } }).catch(error => {
    console.warn('[Pickup] Could not update live vote counter:', error.message);
  });
}

function positionCountField(position) {
  return 'positionCounts.' + position;
}

let watcher;
let checking = false;
const INSTANCE_ID = randomUUID();

async function acquirePickupLock(name, leaseMs = 120000) {
  const collection = PickupQueue.db.collection('pickup_locks');
  const now = new Date();
  const ownerToken = INSTANCE_ID + ':' + randomUUID();
  try {
    const result = await collection.findOneAndUpdate(
      { _id: name, $or: [{ leaseUntil: { $lte: now } }, { leaseUntil: { $exists: false } }] },
      { $set: { owner: ownerToken, leaseUntil: new Date(now.getTime() + leaseMs) } },
      { upsert: true, returnDocument: 'after' },
    );
    const lock = result?.value || result;
    return lock?.owner === ownerToken ? ownerToken : null;
  } catch (error) {
    if (error.code === 11000) return null;
    throw error;
  }
}

async function releasePickupLock(name, ownerToken) {
  if (!ownerToken) return;
  await PickupQueue.db.collection('pickup_locks').updateOne(
    { _id: name, owner: ownerToken },
    { $set: { owner: null, leaseUntil: new Date(0) } },
  );
}

async function withPickupLock(name, task, leaseMs = 120000) {
  const ownerToken = await acquirePickupLock(name, leaseMs);
  if (!ownerToken) return false;
  try {
    await task();
    return true;
  } finally {
    await releasePickupLock(name, ownerToken).catch(error => console.warn('[Pickup] Could not release ' + name + ' lock:', error.message));
  }
}

function shuffle(items) {
  const result = [...items];
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

function makeTeams(entries) {
  const teams = [
    { teamNumber: 1, entries: [] },
    { teamNumber: 2, entries: [] },
  ];

  for (const position of POSITIONS) {
    const players = shuffle(entries.filter(entry => entry.position === position));
    if (players.length !== PLAYERS_PER_POSITION) {
      throw new Error('Cannot create pickup teams: expected exactly 2 players at ' + position + ', found ' + players.length + '.');
    }
    teams[0].entries.push(players[0]);
    teams[1].entries.push(players[1]);
  }

  return teams;
}

function positionFields(entries) {
  return [
    { name: 'ATTACKERS:', position: 'Attacker' },
    { name: 'MIDFIELDERS:', position: 'Midfielder' },
    { name: 'DEFENDERS:', position: 'Defender' },
    { name: 'GOALKEEPERS:', position: 'GK' },
  ].map(group => {
    const players = entries.filter(entry => entry.position === group.position);
    return {
      name: group.name + ' (' + players.length + '/' + PLAYERS_PER_POSITION + ')',
      value: players.map(entry => '<@' + entry.userId + '>').join('\n') || '-',
      inline: false,
    };
  });
}

function teamLineupField(team, teamLabel) {
  const groups = [
    { label: 'Attackers:', position: 'Attacker' },
    { label: 'Midfielders:', position: 'Midfielder' },
    { label: 'Defenders:', position: 'Defender' },
    { label: 'Goalkeeper:', position: 'GK' },
  ];
  const lines = [];
  for (const group of groups) {
    const players = team.entries
      .filter(entry => entry.position === group.position)
      .map(entry => '<@' + entry.userId + '>')
      .join('\n') || '-';
    lines.push('**' + group.label + '**', players, '');
  }
  return {
    name: teamLabel,
    value: lines.join('\n').trim(),
    inline: true,
  };
}

function teamsLineupFields(teams) {
  return teams.map((team, index) => teamLineupField(team, 'TEAM ' + (index + 1) + ' (' + team.entries.length + '/' + TEAM_SIZE + ')'));
}

function currentPickupEmbed(session) {
  return new EmbedBuilder()
    .setColor(0x2ecc71)
    .setTitle('PICKUP CURRENTLY IN PROGRESS')
    .setDescription('The pickup is underway. Here are the randomized team lineups, split side by side.')
    .addFields(...teamsLineupFields(session.teams))
    .setFooter({ text: '4v4 • One 10-minute game' })
    .setTimestamp();
}

function queueEmbed(session) {
  const lastEvent = (session.activityLogs || []).slice(-1)[0];
  const activity = lastEvent
    ? '\n\n<@' + lastEvent.userId + '> ' + (lastEvent.action === 'joined' ? 'joined as ' : 'left, was ') + lastEvent.position + ' (<t:' + Math.floor(new Date(lastEvent.timestamp).getTime() / 1000) + ':R>)'
    : '';
  return new EmbedBuilder()
    .setColor(0x5865f2)
    .setTitle('Pickup Queue')
    .setDescription('Click **Join Queue** and choose your position. Each position has 2 spots. Once 8 players join (2 per position), the bot randomly creates two balanced teams of 4, with one attacker, midfielder, defender, and goalkeeper on each team.')
    .addFields(
      ...positionFields(session.entries),
      { name: 'Players (' + session.entries.length + '/' + TOTAL_PLAYERS + ')', value: session.entries.length + ' of ' + TOTAL_PLAYERS + ' players joined.' + activity, inline: false },
    )
    .setFooter({ text: 'The queue resets after 30 minutes without any join/leave activity.' })
    .setTimestamp();
}

function queueButtons(disabled = false) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('pickup_queue_join').setLabel('Join Queue').setStyle(ButtonStyle.Success).setDisabled(disabled),
    new ButtonBuilder().setCustomId('pickup_queue_leave').setLabel('Leave Queue').setStyle(ButtonStyle.Secondary).setDisabled(disabled),
  );
}

function teamsEmbed(teams) {
  return new EmbedBuilder()
    .setColor(0x2ecc71)
    .setTitle('Pickup Teams')
    .addFields(...teamsLineupFields(teams))
    .setFooter({ text: 'Random teams • 4v4 • One 10-minute game' })
    .setTimestamp();
}

async function mainChannel(client) {
  const channel = await client.channels.fetch(CHANNEL_ID);
  if (!channel || !channel.isTextBased() || !channel.messages) {
    throw new Error('Pickup channel ' + CHANNEL_ID + ' is unavailable or not a text channel.');
  }
  return channel;
}

async function findPickupPost(channel, client, titles) {
  const messages = await channel.messages.fetch({ limit: 100 });
  return [...messages.values()]
    .filter(message => message.author.id === client.user.id &&
      message.embeds.some(embed => titles.includes(embed.title)))
    .sort((a, b) => b.createdTimestamp - a.createdTimestamp);
}

async function cleanupDuplicatePickupPosts(channel, client, keepMessageId) {
  const posts = await findPickupPost(channel, client, ['Pickup Queue', 'PICKUP CURRENTLY IN PROGRESS']);
  for (const message of posts) {
    if (message.id !== keepMessageId) {
      await message.delete().catch(error => {
        if (error.code !== 10008 && error.code !== 10003) {
          console.warn('[Pickup] Could not remove duplicate pickup post ' + message.id + ':', error.message);
        }
      });
    }
  }
}

async function postQueue(client, session) {
  let postedMessage = null;
  const locked = await withPickupLock('pickup-queue-post', async () => {
    const channel = await mainChannel(client);
    const latest = await PickupQueue.findById(session._id);
    if (!latest || latest.status !== 'waiting') return;

    // Another handler may already have posted this queue while this request waited.
    let message = latest.queueMessageId
      ? await channel.messages.fetch(latest.queueMessageId).catch(() => null)
      : null;

    if (!message) {
      const existing = await findPickupPost(channel, client, ['Pickup Queue']);
      if (existing.length) {
        message = existing[0];
        for (const duplicate of existing.slice(1)) {
          await duplicate.delete().catch(error => {
            if (error.code !== 10008 && error.code !== 10003) {
              console.warn('[Pickup] Could not remove duplicate queue post ' + duplicate.id + ':', error.message);
            }
          });
        }
      }
    }

    if (message) {
      const existingPosts = await findPickupPost(channel, client, ['Pickup Queue']);
      for (const duplicate of existingPosts) {
        if (duplicate.id !== message.id) {
          await duplicate.delete().catch(error => {
            if (error.code !== 10008 && error.code !== 10003) {
              console.warn('[Pickup] Could not remove duplicate queue post ' + duplicate.id + ':', error.message);
            }
          });
        }
      }
      await message.edit({
        content: null,
        embeds: [queueEmbed(latest)],
        components: [queueButtons()],
        allowedMentions: { parse: [] },
      }).catch(async error => {
        if (error.code !== 10008 && error.code !== 10003) throw error;
        message = null;
      });
    }

    if (!message) {
      console.log('[Pickup] Sending a fresh queue embed to #' + channel.name + ' (' + channel.id + ').');
      try {
        message = await channel.send({
          embeds: [queueEmbed(latest)],
          components: [queueButtons()],
          allowedMentions: { parse: [] },
        });
      } catch (firstError) {
        console.error('[Pickup] Queue send failed; checking whether Discord received it:', firstError);
        await new Promise(resolve => setTimeout(resolve, 2000));
        const existing = await findPickupPost(channel, client, ['Pickup Queue']);
        if (existing.length) {
          message = existing[0];
          for (const duplicate of existing.slice(1)) {
            await duplicate.delete().catch(() => {});
          }
        } else {
          throw firstError;
        }
      }
    }

    await PickupQueue.updateOne(
      { _id: latest._id, status: 'waiting' },
      { $set: {
        queueMessageId: message.id,
        channelId: channel.id,
        guildId: channel.guildId,
        lastActivityAt: latest.lastActivityAt || new Date(),
      } },
    );
    postedMessage = message;
    console.log('[Pickup] Queue post is active. Message ID: ' + message.id);
  });

  if (!locked) {
    // Another process owns queue creation; reuse its result instead of sending a second post.
    const latest = await PickupQueue.findById(session._id);
    if (latest?.queueMessageId) {
      const channel = await mainChannel(client);
      postedMessage = await channel.messages.fetch(latest.queueMessageId).catch(() => null);
    }
  }
  return postedMessage;
}

async function updateQueuePost(client, session, disabled = false) {
  const channel = await mainChannel(client);
  const message = session.queueMessageId ? await channel.messages.fetch(session.queueMessageId).catch(() => null) : null;
  if (!message) return postQueue(client, session);
  const latestEvent = (session.activityLogs || []).slice(-1)[0];
  await message.edit({
    content: latestEvent ? '<@' + latestEvent.userId + '>' : null,
    embeds: [queueEmbed(session)],
    components: [queueButtons(disabled)],
    allowedMentions: { users: latestEvent ? [latestEvent.userId] : [] },
  });
}

async function getSession(client) {
  const channel = await mainChannel(client);
  let session = await PickupQueue.findOne({ key: 'main' });
  if (!session) {
    session = await PickupQueue.create({ key: 'main', guildId: channel.guildId, channelId: channel.id, status: 'waiting', entries: [], teams: [] });
  }
  if (session.status === 'waiting' && !session.queueMessageId) {
    await postQueue(client, session);
  } else if (session.status !== 'waiting') {
    await updateQueuePost(client, session, true).catch(() => {});
  }
  // Recover if the process restarted after marking the queue full but before creating its thread.
  if (session.status === 'high_rank' && !session.threadId && session.queueMessageId) {
    await createHostingThread(client, session);
  }
  return PickupQueue.findOne({ key: 'main' });
}

async function deleteBotMessagesInPickupChannel(client, channel) {
  let before;
  let deleted = 0;

  while (true) {
    const batch = await channel.messages.fetch({ limit: 100, ...(before ? { before } : {}) });
    if (!batch.size) break;

    const botMessages = batch.filter(message => message.author.id === client.user.id);
    for (const message of botMessages.values()) {
      await message.delete().then(() => { deleted++; }).catch(error => {
        if (error.code !== 10008 && error.code !== 10003) {
          console.warn('Could not delete pickup bot message ' + message.id + ':', error.message);
        }
      });
    }

    before = batch.last().id;
    if (batch.size < 100) break;
  }

  if (deleted) console.log('Deleted ' + deleted + ' previous bot messages from the pickup channel.');
}

async function closeOldThread(client, session) {
  const channel = await mainChannel(client);
  if (session.activeStatusMessageId) {
    const statusMessage = await channel.messages.fetch(session.activeStatusMessageId).catch(() => null);
    if (statusMessage) await statusMessage.delete().catch(() => {});
  }
  if (session.queueMessageId) {
    const queueMessage = await channel.messages.fetch(session.queueMessageId).catch(() => null);
    if (queueMessage) await queueMessage.delete().catch(() => {});
  }
  if (session.threadId) {
    const thread = await client.channels.fetch(session.threadId).catch(() => null);
    if (thread && typeof thread.delete === 'function') await thread.delete('Pickup session ended').catch(() => {});
  }
}

async function finishPickup(client, session, noHost = false, customNotice = null) {
  const reset = await PickupQueue.findOneAndUpdate(
    { _id: session._id, status: { $in: ['high_rank', 'host_vote', 'active'] } },
    { $set: {
      status: 'waiting', entries: [], positionCounts: { Attacker: 0, Midfielder: 0, Defender: 0, GK: 0 }, activityLogs: [], lastActivityAt: new Date(), teams: [], threadId: null, threadCreatedAt: null,
      highRankDeadlineAt: null, activeStatusMessageId: null, hostingMessageId: null, hostUserId: null,
      twoPlayerPingSent: false,
      fourPlayerPingSent: false,
      hostIsHighRank: false,
      failedHostUserIds: [],
      hostLinkDeadlineAt: null,
      hostAnnouncementMessageId: null,
      hostTimeoutMessageId: null,
      hostReminderSentAt: null,
      hostReminderMessageId: null,
      hostCheckReminderAt: null,
      hostCheckReminderMessageId: null,
      hostVoteMessageId: null,
      hostLinkReceivedAt: null,
      hostYesVotes: [],
      hostPollWinner: null,
      hostReadyMessageId: null,
      hostReadyAt: null,
      gameNeverStartedVotes: [],
      gameDecisionReminderAt: null,
      gameDecisionReminderMessageId: null,
      gameStartedVotes: [],
      gameEndedVotes: [],
      gameEndedPromptMessageId: null,
      threadCloseAt: null,
      noHostVotes: [], queueMessageId: null,
    } },
    { new: true },
  );
  if (!reset) return;
  await closeOldThread(client, session);
  const channel = await mainChannel(client);
  await sendPinned(channel, {
    content: customNotice || (noHost
      ? 'Three hosting attempts ended without a private server link. This pickup has been cancelled. A new queue is open below.'
      : 'Pickup has ended. A new queue is open below.'),
    allowedMentions: { parse: [] },
  });
  await postQueue(client, reset);
}

async function activateHost(client, session, userId, sourceStatus) {
  if ((session.failedHostUserIds || []).includes(userId)) return false;
  const updated = await PickupQueue.findOneAndUpdate(
    { _id: session._id, status: sourceStatus, hostUserId: null, failedHostUserIds: { $ne: userId } },
    { $set: {
      status: 'active',
      hostUserId: userId,
      noHostVotes: [],
      hostLinkDeadlineAt: new Date(Date.now() + (sourceStatus === 'high_rank' ? HIGH_RANK_HOST_LINK_WAIT : HOST_LINK_WAIT)),
      hostIsHighRank: sourceStatus === 'high_rank',
      hostAnnouncementMessageId: null,
      hostTimeoutMessageId: null,
      hostReminderSentAt: null,
      hostReminderMessageId: null,
      hostCheckReminderAt: null,
      hostCheckReminderMessageId: null,
      hostYesVotes: [],
      hostPollWinner: null,
      hostReadyMessageId: null,
      hostReadyAt: null,
      gameNeverStartedVotes: [],
      gameDecisionReminderAt: null,
      gameDecisionReminderMessageId: null,
      gameStartedVotes: [],
      gameEndedVotes: [],
      gameEndedPromptMessageId: null,
      threadCloseAt: null,
    } },
    { new: true },
  );
  if (!updated) return false;
  const thread = await client.channels.fetch(updated.threadId).catch(() => null);
  if (!thread || !thread.isTextBased()) return false;

  const announcement = sourceStatus === 'high_rank'
    ? 'A high rank has been selected, <@' + userId + '> for this pickup. They have **30 minutes** to send the private server (PS) link and get the pickup going with everyone.'
    : '<@' + userId + '> has been elected to host the match. Please send the private server link within **1 minute**.';
  if (updated.hostingMessageId) {
    const prompt = await thread.messages.fetch(updated.hostingMessageId).catch(() => null);
    if (prompt) {
      await prompt.edit({
        embeds: [new EmbedBuilder().setColor(0x2ecc71).setTitle('Host Selected').setDescription(announcement)],
        components: [new ActionRowBuilder().addComponents(
          new ButtonBuilder().setCustomId('pickup_host_claimed').setLabel('Host Selected').setStyle(ButtonStyle.Success).setDisabled(true),
        )],
        allowedMentions: { parse: [] },
      }).catch(() => {});
    }
  }
  const announcementMessage = await sendPinned(thread, {
    content: announcement,
    allowedMentions: { users: [userId] },
  });
  await PickupQueue.updateOne(
    { _id: updated._id, status: 'active', hostUserId: userId },
    { $set: {
      hostAnnouncementMessageId: announcementMessage.id,
      hostTimeoutMessageId: null,
    } },
  );

  const channel = await mainChannel(client);
  if (updated.queueMessageId) {
    const statusMessage = await channel.messages.fetch(updated.queueMessageId).catch(() => null);
    if (statusMessage) {
      await statusMessage.edit({
        content: null,
        embeds: [currentPickupEmbed(updated)],
        components: [],
        allowedMentions: { parse: [] },
      });
    }
  }
  await PickupQueue.updateOne({ _id: updated._id }, { $set: { activeStatusMessageId: updated.queueMessageId || null } });
  return true;
}

async function createHostingChannel(client, session) {
  const channel = await mainChannel(client);
  const participantIds = [...new Set(session.entries.map(entry => entry.userId))];
  const permissionOverwrites = [
    { id: channel.guild.id, deny: [PermissionFlagsBits.ViewChannel] },
    {
      id: client.user.id,
      allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ReadMessageHistory, PermissionFlagsBits.ManageChannels, PermissionFlagsBits.ManageMessages],
    },
    {
      id: HIGH_RANK_ROLE_ID,
      allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ReadMessageHistory],
    },
    ...participantIds.map(userId => ({
      id: userId,
      allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ReadMessageHistory],
    })),
  ];
  const scrimChannel = await channel.guild.channels.create({
    name: 'pickup-scrim',
    type: ChannelType.GuildText,
    ...(channel.parentId ? { parent: channel.parentId } : {}),
    permissionOverwrites,
    reason: 'Private pickup scrim channel',
  });
  await PickupQueue.updateOne({ _id: session._id, status: 'high_rank' }, { $set: { threadId: scrimChannel.id } });
  const players = session.entries.map(entry => '<@' + entry.userId + '>').join(' ');
  await scrimChannel.send({
    content: players + ' A pickup has filled! Check the teams and hosting request below.',
    allowedMentions: { users: session.entries.map(entry => entry.userId) },
  });
  await sendPinned(scrimChannel, { embeds: [teamsEmbed(session.teams)], allowedMentions: { parse: [] } });
  const hostEmbed = new EmbedBuilder()
    .setColor(0xf1c40f)
    .setTitle('High Rank Hosting')
    .setDescription('A high rank has **1 minute** to claim hosting. Click **Host** if you can host the scrim and send the private server (PS) link. If no high rank claims hosting within one minute, the players will decide who can host.')
    .addFields({ name: 'Match format', value: '4v4 • One 10-minute game' })
    .setTimestamp();
  const hostButton = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('pickup_highrank_host:' + session._id).setLabel('Host').setStyle(ButtonStyle.Success),
  );
  const hostPrompt = await sendPinned(scrimChannel, {
    content: '<@&' + HIGH_RANK_ROLE_ID + '> A high-rank host is needed for this pickup.',
    embeds: [hostEmbed],
    components: [hostButton],
    allowedMentions: { roles: [HIGH_RANK_ROLE_ID] },
  });
  await PickupQueue.updateOne({ _id: session._id, status: 'high_rank' }, { $set: { hostingMessageId: hostPrompt.id } });
}

async function enterHostVote(client, session) {
  const updated = await PickupQueue.findOneAndUpdate(
    { _id: session._id, status: 'high_rank' },
    { $set: { status: 'host_vote' } },
    { new: true },
  );
  if (!updated) return;
  const thread = await client.channels.fetch(updated.threadId).catch(() => null);
  if (!thread || !thread.isTextBased()) return;
  if (updated.hostingMessageId) {
    const prompt = await thread.messages.fetch(updated.hostingMessageId).catch(() => null);
    if (prompt) {
      await prompt.edit({
        embeds: [new EmbedBuilder().setColor(0xed4245).setTitle('No High Rank Available')
          .setDescription('No high rank claimed hosting within one minute. The players can now decide who will host.')],
        components: [new ActionRowBuilder().addComponents(
          new ButtonBuilder().setCustomId('pickup_host_unavailable').setLabel('Hosting Window Closed').setStyle(ButtonStyle.Secondary).setDisabled(true),
        )],
        allowedMentions: { parse: [] },
      }).catch(() => {});
    }
  }
  const players = updated.entries.map(entry => '<@' + entry.userId + '>').join(' ');
  const hostVotePrompt = await sendPinned(thread, {
    content: players + '\nNo high rank is currently available to host this scrim. If you can host, type **host** in this channel. If nobody can host, type **nohost**. Each player can vote once. If 5 players vote nohost, the pickup will be cancelled.\n\nThis pickup channel will close automatically after 30 minutes.',
    allowedMentions: { users: updated.entries.map(entry => entry.userId) },
  });
  await PickupQueue.updateOne({ _id: updated._id, status: 'host_vote' }, { $set: { hostVoteMessageId: hostVotePrompt.id } });
}

async function tick(client) {
  if (checking) return;
  checking = true;
  let lockOwnerToken = null;
  try {
    lockOwnerToken = await acquirePickupLock('pickup-tick', 120000);
    if (!lockOwnerToken) return;
    let session = await PickupQueue.findOne({ key: 'main' });
    if (!session) {
      await getSession(client);
      return;
    }
    if (session.status === 'waiting') {
      const channel = await mainChannel(client);
      const message = session.queueMessageId ? await channel.messages.fetch(session.queueMessageId).catch(() => null) : null;
      if (!message) {
        const recovered = await PickupQueue.findOneAndUpdate(
          { _id: session._id, status: 'waiting' },
          { $set: { queueMessageId: null } },
          { new: true },
        );
        if (recovered) await postQueue(client, recovered);
        return;
      }
      const lastActivity = session.lastActivityAt ? new Date(session.lastActivityAt).getTime() : message.createdTimestamp;
      if (Date.now() - lastActivity >= QUEUE_TIMEOUT) {
        await message.delete().catch(() => {});
        const cutoff = new Date(Date.now() - QUEUE_TIMEOUT);
        const fresh = await PickupQueue.findOneAndUpdate(
          { _id: session._id, status: 'waiting', lastActivityAt: { $lte: cutoff } },
          { $set: { entries: [], positionCounts: { Attacker: 0, Midfielder: 0, Defender: 0, GK: 0 }, activityLogs: [], lastActivityAt: new Date(), queueMessageId: null, twoPlayerPingSent: false, fourPlayerPingSent: false } },
          { new: true },
        );
        if (fresh) await postQueue(client, fresh);
      }
      return;
    }
    if (session.status === 'high_rank' && session.highRankDeadlineAt && Date.now() >= new Date(session.highRankDeadlineAt).getTime()) {
      await enterHostVote(client, session);
      return;
    }
    if (session.status === 'active' && session.hostIsHighRank && session.hostLinkDeadlineAt && Date.now() >= new Date(session.hostLinkDeadlineAt).getTime() && !session.hostLinkReceivedAt) {
      await finishPickup(client, session, false, 'Pickup has ended.');
      return;
    }
    if (session.status === 'active' && !session.hostIsHighRank && session.hostLinkDeadlineAt &&
        Date.now() >= new Date(session.hostLinkDeadlineAt).getTime() && !session.hostReminderSentAt) {
      const claimedReminder = await PickupQueue.findOneAndUpdate(
        { _id: session._id, status: 'active', hostUserId: session.hostUserId, hostLinkDeadlineAt: session.hostLinkDeadlineAt, hostReminderSentAt: null },
        { $set: { hostReminderSentAt: new Date() } },
        { new: true },
      );
      if (claimedReminder) {
        const thread = await client.channels.fetch(claimedReminder.threadId).catch(() => null);
        if (thread && thread.isTextBased()) {
          const players = claimedReminder.entries.map(entry => '<@' + entry.userId + '>').join(' ');
          try {
            const reminderMessage = await sendPinned(thread, {
              content: players + '\n@everyone Did <@' + claimedReminder.hostUserId + '> send the PS link? Type **yes** or **no** in this channel. The first side to reach **4 votes** wins. You do not need to reply to this message.\\n📊 **Live votes:** YES 0/4 | NO 0/4',
              allowedMentions: { parse: ['everyone'], users: claimedReminder.entries.map(entry => entry.userId) },
            });
            await PickupQueue.updateOne(
              { _id: claimedReminder._id, status: 'active', hostUserId: claimedReminder.hostUserId },
              { $set: { hostReminderMessageId: reminderMessage.id } },
            );
          } catch (error) {
            await PickupQueue.updateOne(
              { _id: claimedReminder._id, status: 'active', hostUserId: claimedReminder.hostUserId },
              { $set: { hostReminderSentAt: null } },
            );
            throw error;
          }
        }
      }
    }
    if (session.status === 'active' && !session.hostIsHighRank && session.hostReminderSentAt &&
        !session.hostCheckReminderAt && Date.now() >= new Date(session.hostReminderSentAt).getTime() + 30 * 1000) {
      const claimedSecond = await PickupQueue.findOneAndUpdate(
        { _id: session._id, status: 'active', hostUserId: session.hostUserId, hostCheckReminderAt: null, hostReadyAt: null },
        { $set: { hostCheckReminderAt: new Date() } },
        { new: true },
      );
      if (claimedSecond) {
        const thread = await client.channels.fetch(claimedSecond.threadId).catch(() => null);
        if (thread && thread.isTextBased()) {
          const players = claimedSecond.entries.map(entry => '<@' + entry.userId + '>').join(' ');
          const second = await sendPinned(thread, {
            content: players + '\n@everyone Reminder: did <@' + claimedSecond.hostUserId + '> send the PS link? Type **yes** or **no** here. First side to **4 votes** wins.\\n📊 **Live votes:** YES ' + (claimedSecond.hostYesVotes || []).length + '/4 | NO ' + (claimedSecond.noHostVotes || []).length + '/4',
            allowedMentions: { parse: ['everyone'], users: claimedSecond.entries.map(entry => entry.userId) },
          });
          await PickupQueue.updateOne(
            { _id: claimedSecond._id, status: 'active', hostUserId: claimedSecond.hostUserId },
            { $set: {
              hostCheckReminderMessageId: second.id,
              hostReminderMessageId: claimedSecond.hostReminderMessageId || second.id,
            } },
          );
        }
      }
    }
    if (session.status === 'active' && session.hostReadyAt && !session.threadCloseAt &&
        !session.gameDecisionReminderAt &&
        Date.now() >= new Date(session.hostReadyAt).getTime() + 60 * 1000) {
      const claimedReminder = await PickupQueue.findOneAndUpdate(
        { _id: session._id, status: 'active', hostReadyAt: session.hostReadyAt, threadCloseAt: null, gameDecisionReminderAt: null },
        { $set: { gameDecisionReminderAt: new Date() } },
        { new: true },
      );
      if (claimedReminder) {
        const thread = await client.channels.fetch(claimedReminder.threadId).catch(() => null);
        if (thread && thread.isTextBased()) {
          const players = claimedReminder.entries.map(entry => '<@' + entry.userId + '>').join(' ');
          try {
            const reminder = await sendPinned(thread, {
              content: players + '\nDid the game start? If so, type **gamestarted** in this channel. If it never started, type **gameneverstarted**.',
              allowedMentions: { parse: ['everyone'], users: claimedReminder.entries.map(entry => entry.userId) },
            });
            await PickupQueue.updateOne(
              { _id: claimedReminder._id, status: 'active', threadCloseAt: null },
              { $set: { gameDecisionReminderMessageId: reminder.id } },
            );
          } catch (error) {
            await PickupQueue.updateOne(
              { _id: claimedReminder._id, status: 'active', threadCloseAt: null },
              { $set: { gameDecisionReminderAt: null } },
            );
            throw error;
          }
        }
      }
    }
    // The nohost instructions are posted immediately when a host is elected.
    // Keep the deadline in the session so early nohost replies are rejected.
    if (['high_rank', 'host_vote', 'active'].includes(session.status) && session.threadCreatedAt) {
      const fallbackCloseAt = session.hostReadyAt
        ? new Date(session.hostReadyAt).getTime() + 30 * 60 * 1000
        : new Date(session.threadCreatedAt).getTime() + SESSION_TIMEOUT;
      const closeAt = session.threadCloseAt ? new Date(session.threadCloseAt).getTime() : fallbackCloseAt;
      if (Date.now() >= closeAt) await finishPickup(client, session, false);
    }
  } catch (error) {
    console.error('Pickup background task failed:', error);
  } finally {
    if (lockOwnerToken) await releasePickupLock('pickup-tick', lockOwnerToken).catch(error => console.warn('[Pickup] Could not release tick lock:', error.message));
    checking = false;
  }
}

async function initialize(client) {
  const ran = await withPickupLock('pickup-initialize', async () => {
    const channel = await mainChannel(client);
    let session = await PickupQueue.findOne({ key: 'main' });

    if (!session) {
      session = await PickupQueue.create({
        key: 'main',
        guildId: channel.guildId,
        channelId: channel.id,
        status: 'waiting',
        entries: [],
        positionCounts: { Attacker: 0, Midfielder: 0, Defender: 0, GK: 0 },
        activityLogs: [],
        teams: [],
        lastActivityAt: new Date(),
      });
    }

    // Keep the persisted pickup state across restarts. Deadlines and votes are
    // stored in MongoDB, so tick() can resume overdue work after startup.
    if (session.status === 'waiting') {
      await postQueue(client, session);
      console.log('[Pickup] Restored the existing queue after restart.');
      return;
    }

    let scrimChannel = session.threadId
      ? await client.channels.fetch(session.threadId).catch(() => null)
      : null;

    if (!scrimChannel && session.status === 'high_rank' && !session.threadId) {
      // Recover a crash that happened after the queue filled but before the
      // private pickup channel ID was saved.
      await createHostingChannel(client, session);
      session = await PickupQueue.findById(session._id);
      scrimChannel = session?.threadId
        ? await client.channels.fetch(session.threadId).catch(() => null)
        : null;
    }

    if (!scrimChannel) {
      // A private channel was deleted while the bot was offline, or a saved
      // active session has no channel to resume. End it safely and reopen queue.
      const latest = await PickupQueue.findById(session._id);
      if (latest && ['high_rank', 'host_vote', 'active'].includes(latest.status)) {
        await finishPickup(client, latest, false,
          'The previous pickup channel was unavailable after a bot restart. That pickup has been closed and a new queue is open below.');
      }
      return;
    }

    console.log('[Pickup] Restored pickup session ' + session.status + ' in channel ' + scrimChannel.id + '.');
  }, 120000);

  if (!ran) {
    console.log('[Pickup] Another bot instance is already initializing the queue; skipping duplicate startup.');
    return;
  }

  if (!watcher) {
    watcher = setInterval(() => tick(client), 5000);
    watcher.unref();
  }
  await tick(client);
}

async function handleButton(interaction) {
  if (interaction.customId === 'pickup_queue_join') {
    const session = await PickupQueue.findOne({ key: 'main', status: 'waiting' });
    if (!session) return interaction.reply({ content: 'A pickup is already in progress. Please wait until it ends.', flags: MessageFlags.Ephemeral });
    if (session.entries.some(entry => entry.userId === interaction.user.id)) {
      return interaction.reply({ content: 'You are already in the queue.', flags: MessageFlags.Ephemeral });
    }
    const available = POSITIONS;
    const menu = new StringSelectMenuBuilder()
      .setCustomId('pickup_position_select')
      .setPlaceholder('Choose your position')
      .addOptions(available.map(position => ({ label: position, value: position })));
    return interaction.reply({
      content: 'Choose the position you want to play:',
      components: [new ActionRowBuilder().addComponents(menu)],
      flags: MessageFlags.Ephemeral,
    });
  }

  if (interaction.customId === 'pickup_queue_leave') {
    const session = await PickupQueue.findOne({ key: 'main', status: 'waiting' });
    if (!session || !session.entries.some(entry => entry.userId === interaction.user.id)) {
      return interaction.reply({ content: 'You are not in the current queue.', flags: MessageFlags.Ephemeral });
    }
    const leavingEntry = session.entries.find(entry => entry.userId === interaction.user.id);
    const updated = await PickupQueue.findOneAndUpdate(
      { _id: session._id, status: 'waiting', 'entries.userId': interaction.user.id },
      {
        $pull: { entries: { userId: interaction.user.id } },
        $push: { activityLogs: { $each: [{ userId: interaction.user.id, action: 'left', position: session.entries.find(entry => entry.userId === interaction.user.id).position, timestamp: new Date() }], $slice: -3 } },
        $set: { lastActivityAt: new Date() },
        $inc: { [positionCountField(leavingEntry.position)]: -1 },
      },
      { new: true },
    );
    if (updated) await updateQueuePost(interaction.client, updated);
    return interaction.reply({ content: 'You left the queue.', flags: MessageFlags.Ephemeral });
  }

  if (interaction.customId.startsWith('pickup_highrank_host:')) {
    const id = interaction.customId.split(':')[1];
    const session = await PickupQueue.findById(id);
    if (!session || session.status !== 'high_rank') return interaction.reply({ content: 'The high-rank hosting window has closed.', flags: MessageFlags.Ephemeral });
    const member = await interaction.guild.members.fetch(interaction.user.id).catch(() => null);
    if (!member || !member.roles.cache.has(HIGH_RANK_ROLE_ID)) {
      return interaction.reply({ content: 'Only the High Rank role can claim hosting during this one-minute window.', flags: MessageFlags.Ephemeral });
    }
    const claimed = await activateHost(interaction.client, session, interaction.user.id, 'high_rank');
    return interaction.reply({ content: claimed ? 'You claimed hosting for this pickup.' : 'Someone already claimed hosting.', flags: MessageFlags.Ephemeral });
  }
}

async function handleSelect(interaction) {
  if (interaction.customId !== 'pickup_position_select') return;
  const position = interaction.values[0];
  if (!POSITIONS.includes(position)) {
    return interaction.reply({ content: 'That position is not valid.', flags: MessageFlags.Ephemeral });
  }
  const session = await PickupQueue.findOne({ key: 'main', status: 'waiting' });
  if (!session) {
    return interaction.update({ content: 'A pickup is already in progress. Please wait until it ends.', components: [] });
  }
  if (session.entries.some(entry => entry.userId === interaction.user.id)) {
    return interaction.update({ content: 'You are already in the queue.', components: [] });
  }
  const updated = await PickupQueue.findOneAndUpdate(
    {
      _id: session._id,
      status: 'waiting',
      'entries.userId': { $ne: interaction.user.id },
      [positionCountField(position)]: { $lt: PLAYERS_PER_POSITION },
      $expr: { $lt: [{ $size: '$entries' }, TOTAL_PLAYERS] },
    },
    {
        $push: {
          entries: { userId: interaction.user.id, username: interaction.user.username, position, joinedAt: new Date() },
          activityLogs: { $each: [{ userId: interaction.user.id, action: 'joined', position, timestamp: new Date() }], $slice: -3 },
        },
        $set: { lastActivityAt: new Date() },
        $inc: { [positionCountField(position)]: 1 },
      },
    { new: true },
  );
  if (!updated) {
    return interaction.update({ content: 'That position was just taken or the queue filled. Please try again.', components: [] });
  }

  await interaction.update({
    content: 'You joined as **' + position + '** (' + updated.entries.filter(entry => entry.position === position).length + '/' + PLAYERS_PER_POSITION + ' for this position; ' + updated.entries.length + '/' + TOTAL_PLAYERS + ' total).',
    components: [],
  });

  // Claim the two-player notification exactly once per queue cycle. This also
  // works if a third player joins before this handler reaches the ping logic.
  if (updated.entries.length >= 2) {
    const shouldPing = await PickupQueue.findOneAndUpdate(
      {
        _id: updated._id,
        status: { $in: ['waiting', 'high_rank'] },
        twoPlayerPingSent: { $ne: true },
        $expr: { $gte: [{ $size: '$entries' }, 2] },
      },
      { $set: { twoPlayerPingSent: true } },
      { new: true },
    );
    if (shouldPing) {
      const channel = await mainChannel(interaction.client);
      try {
        await channel.send({
          content: '2 people have joined the Queue, <@&' + PING_ROLE_ID + '> join up!',
          allowedMentions: { roles: [PING_ROLE_ID] },
        });
      } catch (error) {
        await PickupQueue.updateOne(
          { _id: updated._id, twoPlayerPingSent: true, status: { $in: ['waiting', 'high_rank'] } },
          { $set: { twoPlayerPingSent: false } },
        );
        throw error;
      }
    }
  }

  if (updated.entries.length >= 4) {
    const shouldPingFour = await PickupQueue.findOneAndUpdate(
      {
        _id: updated._id,
        status: { $in: ['waiting', 'high_rank'] },
        fourPlayerPingSent: { $ne: true },
        $expr: { $gte: [{ $size: '$entries' }, 4] },
      },
      { $set: { fourPlayerPingSent: true } },
      { new: true },
    );
    if (shouldPingFour) {
      const channel = await mainChannel(interaction.client);
      try {
        await channel.send({
          content: '4 people have joined the Queue, <@&' + PING_ROLE_ID + '> join up!',
          allowedMentions: { roles: [PING_ROLE_ID] },
        });
      } catch (error) {
        await PickupQueue.updateOne(
          { _id: updated._id, fourPlayerPingSent: true, status: { $in: ['waiting', 'high_rank'] } },
          { $set: { fourPlayerPingSent: false } },
        );
        throw error;
      }
    }
  }

  if (updated.entries.length === TOTAL_PLAYERS) {
    const teams = makeTeams(updated.entries);
    const prepared = await PickupQueue.findOneAndUpdate(
      { _id: updated._id, status: 'waiting', $expr: { $eq: [{ $size: '$entries' }, TOTAL_PLAYERS] } },
      { $set: { status: 'high_rank', teams, threadCreatedAt: new Date(), highRankDeadlineAt: new Date(Date.now() + HIGH_RANK_WAIT), failedHostUserIds: [], hostLinkDeadlineAt: null, hostAnnouncementMessageId: null, hostTimeoutMessageId: null, noHostVotes: [] } },
      { new: true },
    );
    if (prepared) {
      const channel = await mainChannel(interaction.client);
      const queueMessage = prepared.queueMessageId ? await channel.messages.fetch(prepared.queueMessageId).catch(() => null) : null;
      if (queueMessage) {
        await queueMessage.edit({
          content: null,
          embeds: [currentPickupEmbed(prepared)],
          components: [],
          allowedMentions: { parse: [] },
        });
        await queueMessage.pin().catch(error => console.warn('[Pickup] Could not pin the completed pickup lineup:', error.message));
        await PickupQueue.updateOne({ _id: prepared._id }, { $set: { activeStatusMessageId: queueMessage.id } });
      }
      await createHostingChannel(interaction.client, prepared);
    }
  } else {
    await updateQueuePost(interaction.client, updated);
  }
}

async function handleMessage(message) {
  if (!message.guild || message.author.bot) return;
  const session = await PickupQueue.findOne({
    key: 'main',
    threadId: message.channel.id,
    status: { $in: ['host_vote', 'active'] },
  });
  if (!session) return;

  const response = message.content.trim().toLowerCase();
  const isPrivateServerLink = /https?:\/\/(?:www\.)?roblox\.com\/[^\s]*?(?:privateServerLinkCode=|\/share\?code=)/i.test(message.content);

  if (session.status === 'active') {
    if (message.author.id === session.hostUserId && isPrivateServerLink) {
      const saved = await PickupQueue.updateOne(
        { _id: session._id, status: 'active', hostUserId: message.author.id, hostLinkReceivedAt: null },
        { $set: { hostLinkReceivedAt: new Date() } },
      );
      if (saved.modifiedCount) {
        if (session.hostIsHighRank) {
          const players = session.entries.map(entry => '<@' + entry.userId + '>').join(' ');
          const readyPrompt = await sendPinned(message.channel, {
            content: players + '\nJoin the private server link and play the pickup together with everyone in this queue. Once the game starts, type **gamestarted** in this channel. If the game never starts, type **gameneverstarted**.',
            allowedMentions: { users: session.entries.map(entry => entry.userId) },
          });
          await PickupQueue.updateOne(
            { _id: session._id, status: 'active', hostUserId: message.author.id, hostReadyAt: null },
            { $set: { hostReadyMessageId: readyPrompt.id, hostReadyAt: new Date() } },
          );
          await message.reply({ content: 'Private server link received. The players can join now.', allowedMentions: { parse: [] } });
        } else {
          await message.reply({ content: 'Private server link received. The players will confirm it when the one-minute check appears.', allowedMentions: { parse: [] } });
        }
      }
      return;
    }

    if (session.entries.some(entry => entry.userId === message.author.id)) {
      if (response === 'yes' || response === 'no') {
        if (session.hostIsHighRank || !session.hostReminderMessageId || !session.hostReminderSentAt) return;
        if (response === 'yes' && !session.hostLinkReceivedAt) {
          await message.reply({ content: 'The host has not sent a PS link yet, so a yes vote cannot count.', allowedMentions: { parse: [] } });
          return;
        }
        const field = response === 'yes' ? 'hostYesVotes' : 'noHostVotes';
        const otherField = response === 'yes' ? 'noHostVotes' : 'hostYesVotes';
        const vote = await PickupQueue.findOneAndUpdate(
          { _id: session._id, status: 'active', hostUserId: session.hostUserId,
            hostReminderMessageId: session.hostReminderMessageId, hostReadyAt: null,
            [field]: { $ne: message.author.id }, [otherField]: { $ne: message.author.id } },
          { $addToSet: { [field]: message.author.id } },
          { new: true },
        );
        if (!vote) {
          const latest = await PickupQueue.findById(session._id);
          if (latest?.[field]?.includes(message.author.id) || latest?.[otherField]?.includes(message.author.id)) {
            await message.reply({ content: 'Your vote has already been counted for this PS check.', allowedMentions: { parse: [] } });
          }
          return;
        }
        const count = (vote[field] || []).length;
        await updateLiveVoteCounter(
          message.channel,
          vote.hostReminderMessageId,
          'YES ' + (vote.hostYesVotes || []).length + '/4 | NO ' + (vote.noHostVotes || []).length + '/4',
        );
        if (count < 4) return;
        const winner = await PickupQueue.findOneAndUpdate(
          { _id: vote._id, status: 'active', hostUserId: vote.hostUserId, hostPollWinner: null, hostReadyAt: null },
          { $set: { hostPollWinner: response } },
          { new: true },
        );
        if (!winner) return;
        if (response === 'yes') {
          const players = winner.entries.map(entry => '<@' + entry.userId + '>').join(' ');
          const ready = await sendPinned(message.channel, {
            content: players + '\n@everyone The host sent the PS link. Join the host\'s link now. Once the game starts, type **gamestarted** here. If it never starts, type **gameneverstarted**.',
            allowedMentions: { parse: ['everyone'], users: vote.entries.map(entry => entry.userId) },
          });
          await PickupQueue.updateOne(
            { _id: winner._id, status: 'active', hostUserId: winner.hostUserId, hostReadyAt: null, hostPollWinner: 'yes' },
            { $set: { hostReadyMessageId: ready.id, hostReadyAt: new Date() } },
          );
        } else {
          const failedHostId = winner.hostUserId;
          const updated = await PickupQueue.findOneAndUpdate(
            { _id: winner._id, status: 'active', hostUserId: failedHostId, hostPollWinner: 'no', noHostVotes: { $size: winner.noHostVotes.length } },
            { $addToSet: { failedHostUserIds: failedHostId },
              $set: { status: 'host_vote', hostUserId: null, hostVoteMessageId: null, hostLinkDeadlineAt: null,
                hostAnnouncementMessageId: null, hostTimeoutMessageId: null, hostReminderSentAt: null,
                hostReminderMessageId: null,
                hostCheckReminderAt: null, hostCheckReminderMessageId: null,
                hostPollWinner: null,
                hostLinkReceivedAt: null, hostYesVotes: [], noHostVotes: [] } },
            { new: true },
          );
          if (!updated) return;
          if (updated.failedHostUserIds.length >= 3) {
            await finishPickup(message.client, updated, true,
              'Three different hosts failed to send a PS link. This pickup has ended. A new queue is open below.');
            return;
          }
          const nextHostPrompt = await sendPinned(message.channel, {
            content: '<@' + failedHostId + '> did not get enough confirmation for the PS link. A new host can now type **host**. Failed hosts cannot volunteer again.',
            allowedMentions: { users: [failedHostId] },
          });
          await PickupQueue.updateOne({ _id: updated._id, status: 'host_vote' }, { $set: { hostVoteMessageId: nextHostPrompt.id } });
        }
        return;
      }

      if (response === 'yeshost') {
        await message.reply({ content: 'Use **yes** or **no** for the host PS check.', allowedMentions: { parse: [] } });
        return;
      }

      if (response === 'gameended') {
        if (!session.gameEndedPromptMessageId) return;
        // Count game-ended votes only after the active pickup's game-ended prompt has been sent.
        const vote = await PickupQueue.findOneAndUpdate(
          {
            _id: session._id,
            status: 'active',
            gameEndedPromptMessageId: session.gameEndedPromptMessageId,
            gameEndedVotes: { $ne: message.author.id },
          },
          { $addToSet: { gameEndedVotes: message.author.id } },
          { new: true },
        );
        if (!vote) {
          const latest = await PickupQueue.findById(session._id);
          if (latest?.gameEndedVotes?.includes(message.author.id)) {
            await message.reply({ content: 'You have already voted that the game ended.', allowedMentions: { parse: [] } });
          } else {
            await message.reply({
              content: 'This game-ended vote could not be counted because this pickup is no longer active.',
              allowedMentions: { parse: [] },
            });
          }
          return;
        }
        const requiredVotes = 4;
        const voteCount = vote.gameEndedVotes.length;
        await updateLiveVoteCounter(
          message.channel,
          vote.gameEndedPromptMessageId,
          voteCount + '/' + requiredVotes + ' players voted to end the pickup',
        );
        if (voteCount >= requiredVotes) {
          await finishPickup(message.client, vote, false,
            'At least half of the players confirmed the game ended. This pickup channel is closed and a new queue is open below.');
        }
        return;
      }

      if (response === 'gamestarted' || response === 'gameneverstarted') {
        const isNeverStarted = response === 'gameneverstarted';
        const validPromptIds = [session.hostReadyMessageId, session.gameDecisionReminderMessageId].filter(Boolean);
        if (!validPromptIds.length) return;
        const voteField = isNeverStarted ? 'gameNeverStartedVotes' : 'gameStartedVotes';
        const existingVotes = isNeverStarted ? (session.gameNeverStartedVotes || []) : (session.gameStartedVotes || []);
        if (existingVotes.includes(message.author.id)) {
          await message.reply({ content: 'You have already voted on the game status.', allowedMentions: { parse: [] } });
          return;
        }
        const vote = await PickupQueue.findOneAndUpdate(
          {
            _id: session._id,
            status: 'active',
            [voteField]: { $ne: message.author.id },
            threadCloseAt: null,
          },
          { $addToSet: { [voteField]: message.author.id } },
          { new: true },
        );
        if (!vote) return;

        const requiredVotes = isNeverStarted
          ? Math.ceil(vote.entries.length / 2)
          : Math.floor(vote.entries.length / 2) + 1;
        const voteCount = (vote[voteField] || []).length;
        const statusCounter = 'GAME STARTED ' + (vote.gameStartedVotes || []).length + '/' + (Math.floor(vote.entries.length / 2) + 1) +
          ' | NEVER STARTED ' + (vote.gameNeverStartedVotes || []).length + '/' + Math.ceil(vote.entries.length / 2);
        await updateLiveVoteCounter(message.channel, vote.hostReadyMessageId, statusCounter);
        if (vote.gameDecisionReminderMessageId) {
          await updateLiveVoteCounter(message.channel, vote.gameDecisionReminderMessageId, statusCounter);
        }

        if (isNeverStarted && voteCount >= requiredVotes) {
          await finishPickup(
            message.client,
            vote,
            false,
            'At least half of the players confirmed the game never started. This pickup has been cancelled and a new queue is open below.',
          );
        } else if (!isNeverStarted && voteCount >= requiredVotes) {
          const closeAt = new Date(Date.now() + 30 * 60 * 1000);
          const scheduled = await PickupQueue.findOneAndUpdate(
            { _id: vote._id, status: 'active', threadCloseAt: null },
            { $set: { threadCloseAt: closeAt } },
            { new: true },
          );
          if (scheduled) {
            const players = scheduled.entries.map(entry => '<@' + entry.userId + '>').join(' ');
            await sendPinned(message.channel, {
              content: players + '\nMore than half of the players confirmed the game started. Play **one 10-minute game**, with a few extra minutes if you want. This pickup channel will automatically close in **30 minutes**, and then a new pickup queue will be posted.',
              allowedMentions: { users: scheduled.entries.map(entry => entry.userId) },
            });
            const gameEndedPrompt = await sendPinned(message.channel, {
              content: '@everyone Once the pickup game ends, type **gameended** in this channel to close the pickup channel. **4 players** must vote.\\n📊 **Live votes:** 0/4 players voted to end the pickup',
              allowedMentions: { parse: ['everyone'] },
            });
            await PickupQueue.updateOne(
              { _id: scheduled._id, status: 'active', threadCloseAt: scheduled.threadCloseAt, gameEndedPromptMessageId: null },
              { $set: { gameEndedPromptMessageId: gameEndedPrompt.id } },
            );
          }
        }
        return;
      }
    }

    if (response === 'nohost' && session.entries.some(entry => entry.userId === message.author.id)) {
      await message.reply({ content: 'Use **yes** or **no** after the host PS check is posted.', allowedMentions: { parse: [] } });
      return;
    }
    return;
  }

  if (!session.entries.some(entry => entry.userId === message.author.id)) return;
  if (response === 'host') {
    if (!session.hostVoteMessageId) return;
    if ((session.failedHostUserIds || []).includes(message.author.id)) {
      await message.reply({ content: 'You cannot host this pickup because you previously failed to provide its private server link.', allowedMentions: { parse: [] } });
      return;
    }
    const claimed = await activateHost(message.client, session, message.author.id, 'host_vote');
    if (!claimed) {
      await message.reply({ content: 'Someone else may have already claimed hosting, or you are not eligible to host again.', allowedMentions: { parse: [] } });
    }
  } else if (response === 'nohost') {
    if (!session.hostVoteMessageId) return;
    const updated = await PickupQueue.findOneAndUpdate(
      { _id: session._id, status: 'host_vote', noHostVotes: { $ne: message.author.id } },
      { $addToSet: { noHostVotes: message.author.id } },
      { new: true },
    );
    if (!updated) return;
    const requiredVotes = Math.floor(updated.entries.length / 2) + 1;
    await message.reply({
      content: 'nohost ' + updated.noHostVotes.length + '/' + requiredVotes,
      allowedMentions: { parse: [] },
    });
    if (updated.noHostVotes.length >= requiredVotes) await finishPickup(message.client, updated, true);
  }
}


async function handleChannelDelete(thread, client) {
  if (!thread?.id) return;
  const session = await PickupQueue.findOne({
    key: 'main',
    threadId: thread.id,
    status: { $in: ['high_rank', 'host_vote', 'active'] },
  });
  if (!session) return;

  // Claim this ending exactly once. Bot-driven cleanup clears threadId before
  // deleting a thread, so it cannot accidentally start another queue.
  const reset = await PickupQueue.findOneAndUpdate(
    {
      _id: session._id,
      threadId: thread.id,
      status: { $in: ['high_rank', 'host_vote', 'active'] },
    },
    {
      $set: {
        status: 'waiting',
        entries: [],
        positionCounts: { Attacker: 0, Midfielder: 0, Defender: 0, GK: 0 },
        activityLogs: [],
        lastActivityAt: new Date(),
        teams: [],
        twoPlayerPingSent: false,
      fourPlayerPingSent: false,
        threadId: null,
        threadCreatedAt: null,
        highRankDeadlineAt: null,
        activeStatusMessageId: null,
        hostingMessageId: null,
        hostUserId: null,
        hostIsHighRank: false,
        failedHostUserIds: [],
        hostLinkDeadlineAt: null,
        hostAnnouncementMessageId: null,
        hostTimeoutMessageId: null,
        hostReminderSentAt: null,
        hostReminderMessageId: null,
        hostCheckReminderAt: null,
        hostPollWinner: null,
        hostVoteMessageId: null,
        hostCheckReminderMessageId: null,
        hostYesVotes: [],
        hostPollWinner: null,
        hostReadyMessageId: null,
        hostReadyAt: null,
        gameNeverStartedVotes: [],
        gameDecisionReminderAt: null,
        gameDecisionReminderMessageId: null,
        gameStartedVotes: [],
        gameEndedVotes: [],
        gameEndedPromptMessageId: null,
        threadCloseAt: null,
        hostLinkReceivedAt: null,
        noHostVotes: [],
        queueMessageId: null,
      },
    },
    { new: true },
  );
  if (!reset) return;

  const channel = await mainChannel(client);
  const trackedIds = new Set(
    [session.queueMessageId, session.activeStatusMessageId].filter(Boolean),
  );
  let before;
  while (true) {
    const batch = await channel.messages.fetch({ limit: 100, ...(before ? { before } : {}) });
    if (!batch.size) break;

    for (const message of batch.values()) {
      if (message.author.id !== client.user.id) continue;
      const pickupEmbed = message.embeds.some(embed =>
        ['Pickup Queue', 'PICKUP CURRENTLY IN PROGRESS'].includes(embed.title),
      );
      const pickupNotice = /2 people have joined the Queue|pickup session has ended|pickup has been cancelled/i.test(message.content || '');
      if (trackedIds.has(message.id) || pickupEmbed || pickupNotice) {
        await message.delete().catch(error => {
          if (error.code !== 10008 && error.code !== 10003) {
            console.warn('[Pickup] Could not remove old scrim message ' + message.id + ':', error.message);
          }
        });
      }
    }

    before = batch.last().id;
    if (batch.size < 100) break;
  }

  await postQueue(client, reset);
  console.log('[Pickup] Private scrim channel ' + thread.id + ' was deleted; old pickup posts were cleared and a fresh queue was posted.');
}

async function closeCurrentPickup(client) {
  const session = await PickupQueue.findOne({
    key: 'main',
    status: { $in: ['high_rank', 'host_vote', 'active'] },
  });
  if (!session) return false;

  await finishPickup(
    client,
    session,
    false,
    'This pickup was closed by a High Rank. A new queue is open below.',
  );
  return true;
}

module.exports = {
  initialize,
  handleButton,
  handleSelect,
  handleMessage,
  closeCurrentPickup,
  handleThreadDelete: handleChannelDelete,
  handleChannelDelete,
};
