const {
  SlashCommandBuilder,
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  StringSelectMenuBuilder,
  MessageFlags,
} = require('discord.js');
const PickupQueue = require('../../models/pickupQueue');

const PICKUP_ROLE_ID = '1561183666976202832';
// Current pickup format: 1 goalkeeper + 1 midfielder + 1 defender.
const QUEUE_SIZE = 3;
const POSITIONS = ['Midfielder', 'Defender', 'GK'];
const POSITION_LABELS = {
  Attacker: 'Attacker',
  Midfielder: 'Midfielder',
  Defender: 'Defender',
  GK: 'Goalkeeper',
};

function shuffle(items) {
  const result = [...items];
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

function buildTeams(entries) {
  const goalkeepers = shuffle(entries.filter(entry => entry.position === 'GK'));
  const attackers = shuffle(entries.filter(entry => entry.position === 'Attacker'));
  const midfielders = shuffle(entries.filter(entry => entry.position === 'Midfielder'));
  const defenders = shuffle(entries.filter(entry => entry.position === 'Defender'));

  if (entries.length === 3) {
    if (goalkeepers.length !== 1 || midfielders.length !== 1 || defenders.length !== 1 || attackers.length !== 0) {
      throw new Error('Pickups require exactly 1 goalkeeper, 1 midfielder, and 1 defender.');
    }
    const assigned = shuffle([goalkeepers[0], midfielders[0], defenders[0]]);
    const teamOneCount = Math.random() < 0.5 ? 1 : 2;
    return [
      { teamNumber: 1, entries: assigned.slice(0, teamOneCount) },
      { teamNumber: 2, entries: assigned.slice(teamOneCount) },
    ];
  }

  if (
    goalkeepers.length !== 2 ||
    attackers.length < 2 || attackers.length > 4 ||
    midfielders.length < 2 || midfielders.length > 4 ||
    entries.length !== 8
  ) {
    throw new Error('The pickup queue does not contain a valid 4v4 position balance.');
  }

  // Each team gets one goalkeeper. Outfield roles are split randomly while
  // ensuring each side has 1-2 attackers and 1-2 midfielders/defenders.
  const teamOneAttackers = attackers.length === 3
    ? (Math.random() < 0.5 ? 1 : 2)
    : attackers.length / 2;
  const teamOneMidfielders = 3 - teamOneAttackers;

  return [
    {
      teamNumber: 1,
      entries: [
        goalkeepers[0],
        ...attackers.slice(0, teamOneAttackers),
        ...midfielders.slice(0, teamOneMidfielders),
      ],
    },
    {
      teamNumber: 2,
      entries: [
        goalkeepers[1],
        ...attackers.slice(teamOneAttackers),
        ...midfielders.slice(teamOneMidfielders),
      ],
    },
  ].map(team => ({ ...team, entries: shuffle(team.entries) }));
}

function buildQueueEmbed(queue) {
  const list = position => {
    const members = queue.entries.filter(entry => entry.position === position);
    return members.length
      ? members.map(entry => `<@${entry.userId}>`).join('\n')
      : '-';
  };

  const embed = new EmbedBuilder()
    .setColor(queue.status === 'completed' ? 0x2ecc71 : 0x5865f2)
    .setTitle(queue.status === 'timed_out' ? 'TIMED OUT' : 'Pickups Queue:')
    .addFields(
      { name: 'Attackers:', value: list('Attacker'), inline: false },
      { name: 'Midfielders:', value: list('Midfielder'), inline: false },
      { name: 'Defenders:', value: list('Defender'), inline: false },
      { name: 'GK:', value: list('GK'), inline: false },
    )
    .setFooter({
      text: queue.status === 'completed'
        ? 'Teams generated • Queue closed'
        : queue.status === 'timed_out'
          ? 'Not enough players joined within 20 minutes.'
          : `Players: ${queue.entries.length}/${QUEUE_SIZE} • 1 GK • 1 Midfielder • 1 Defender`,
    })
    .setTimestamp();

  return embed;
}

function buildTeamsEmbed(teams) {
  const formatTeam = team => {
    const attackers = team.entries.filter(entry => entry.position === 'Attacker');
    const midfielders = team.entries.filter(entry => entry.position === 'Midfielder');
    const defenders = team.entries.filter(entry => entry.position === 'Defender');
    const goalkeeper = team.entries.find(entry => entry.position === 'GK');
    return [
      '\u200b',
      '**ATTACKERS**',
      attackers.map(entry => `<@${entry.userId}>`).join('\n') || '-',
      '',
      '**MIDFIELDERS**',
      midfielders.map(entry => `<@${entry.userId}>`).join('\n') || '-',
      '',
      '**DEFENDERS**',
      defenders.map(entry => `<@${entry.userId}>`).join('\n') || '-',
      '',
      '**GOALKEEPER**',
      goalkeeper ? `<@${goalkeeper.userId}>` : '-',
    ].join('\n');
  };

  return new EmbedBuilder()
    .setColor(0x2ecc71)
    .setTitle('Pickup Teams')
    .addFields(
      { name: '🔵 Team 1', value: formatTeam(teams[0]), inline: true },
      { name: '\u200b', value: '\u200b', inline: true },
      { name: '🔴 Team 2', value: formatTeam(teams[1]), inline: true },
    )
    .setFooter({ text: 'Randomly assigned • 3 players total' })
    .setTimestamp();
}

function buildButtons(disabled = false) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId('pickup-join')
      .setLabel('Join Queue')
      .setStyle(ButtonStyle.Success)
      .setDisabled(disabled),
    new ButtonBuilder()
      .setCustomId('pickup-leave')
      .setLabel('Leave Queue')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(disabled),
  );
}

async function refreshQueue(interaction, queue) {
  const channel = await interaction.client.channels.fetch(queue.channelId);
  if (!channel?.isTextBased() || !channel.messages?.fetch) {
    throw new Error('Pickup queue channel is unavailable.');
  }

  const message = await channel.messages.fetch(queue.messageId);
  await message.edit({
    embeds: [buildQueueEmbed(queue)],
    components: [buildButtons(queue.status === 'completed')],
    allowedMentions: { parse: [] },
  });
}

async function announceJoinOrLeave(interaction, text) {
  await interaction.channel.send({
    content: text,
    allowedMentions: { users: [interaction.user.id] },
  });
}

async function completeQueueIfFull(interaction, queue) {
  if (queue.status !== 'open' || queue.entries.length !== QUEUE_SIZE) return queue;

  const teams = buildTeams(queue.entries);
  const completed = await PickupQueue.findOneAndUpdate(
    {
      _id: queue._id,
      status: 'open',
      $expr: { $eq: [{ $size: { $ifNull: ['$entries', []] } }, QUEUE_SIZE] },
    },
    { $set: { status: 'completed', teams } },
    { new: true },
  );

  if (completed) {
    const channel = await interaction.client.channels.fetch(completed.channelId);
    if (!channel?.isTextBased()) {
      throw new Error('Pickup queue channel is unavailable.');
    }

    const queueMessage = await channel.messages.fetch(completed.messageId);
    const thread = await queueMessage.startThread({
      name: 'Pickup Teams',
      autoArchiveDuration: 60,
      reason: 'Pickup queue filled',
    });
    await Promise.allSettled(completed.entries.map(entry => thread.members.add(entry.userId)));
    await thread.send({
      embeds: [buildTeamsEmbed(completed.teams)],
      allowedMentions: { parse: [] },
    });
    await thread.send({
      content: completed.entries.map(entry => `<@${entry.userId}>`).join(' ') +
        '\n\nThe private server link will be sent shortly. The teams are above this message. In-game, join your team and the position you picked. The teams were sorted randomly.',
      allowedMentions: { users: completed.entries.map(entry => entry.userId) },
    });
    await channel.send({
      content: `Check the thread <#${thread.id}> for the pickup teams and instructions.`,
      allowedMentions: { parse: [] },
    });
    return completed;
  }

  return PickupQueue.findById(queue._id);
}


const PICKUP_TIMEOUT_MS = 20 * 60 * 1000;
let expiryCheckRunning = false;

async function expirePickupQueues(client) {
  if (expiryCheckRunning) return;
  expiryCheckRunning = true;
  try {
    const expired = await PickupQueue.find({
      status: 'open',
      createdAt: { $lte: new Date(Date.now() - PICKUP_TIMEOUT_MS) },
    });
    for (const queue of expired) {
      const updated = await PickupQueue.findOneAndUpdate(
        { _id: queue._id, status: 'open' },
        { $set: { status: 'timed_out' } },
        { new: true },
      );
      if (!updated) continue;
      try {
        const channel = await client.channels.fetch(updated.channelId);
        const message = await channel?.messages?.fetch(updated.messageId);
        if (message) {
          await message.edit({
            embeds: [new EmbedBuilder().setColor(0xed4245).setTitle('TIMED OUT').setDescription('Not enough players joined within 20 minutes.')],
            components: [buildButtons(true)],
            allowedMentions: { parse: [] },
          });
        }
      } catch (error) {
        console.error('Could not mark expired pickup queue:', error);
      }
    }
  } catch (error) {
    console.error('Error checking pickup queue timeouts:', error);
  } finally {
    expiryCheckRunning = false;
  }
}

async function handlePickupButton(interaction) {
  const queue = await PickupQueue.findOne({
    guildId: interaction.guildId,
    messageId: interaction.message.id,
  });

  if (queue?.status === 'open' && Date.now() - new Date(queue.createdAt).getTime() >= PICKUP_TIMEOUT_MS) {
    await expirePickupQueues(interaction.client);
    return interaction.reply({ content: 'This pickup queue has timed out.', flags: MessageFlags.Ephemeral });
  }

  if (!queue || queue.status !== 'open') {
    return interaction.reply({
      content: 'This pickup queue is closed or unavailable.',
      flags: MessageFlags.Ephemeral,
    });
  }

  if (interaction.customId === 'pickup-join') {
    if (queue.entries.some(entry => entry.userId === interaction.user.id)) {
      return interaction.reply({
        content: 'You are already in this pickup queue. Use **Leave Queue** first if you want to change your position.',
        flags: MessageFlags.Ephemeral,
      });
    }

    const menu = new StringSelectMenuBuilder()
      .setCustomId(`pickup-position:${queue.messageId}`)
      .setPlaceholder('Choose the position you want to play')
      .addOptions(
        { label: 'Midfielder', value: 'Midfielder', description: 'One midfielder spot' },
        { label: 'Defender', value: 'Defender', description: 'One defender spot' },
        { label: 'Goalkeeper', value: 'GK', description: 'One goalkeeper spot' },
      );

    return interaction.reply({
      content: 'Choose Goalkeeper, Midfielder, or Defender.',
      components: [new ActionRowBuilder().addComponents(menu)],
      flags: MessageFlags.Ephemeral,
    });
  }

  if (interaction.customId === 'pickup-leave') {
    const existing = queue.entries.find(entry => entry.userId === interaction.user.id);
    if (!existing) {
      return interaction.reply({
        content: 'You are not currently in this pickup queue.',
        flags: MessageFlags.Ephemeral,
      });
    }

    const result = await PickupQueue.updateOne(
      { _id: queue._id, status: 'open', 'entries.userId': interaction.user.id },
      { $pull: { entries: { userId: interaction.user.id } } },
    );

    if (!result.modifiedCount) {
      return interaction.reply({
        content: 'The queue changed before you could leave. Please try again.',
        flags: MessageFlags.Ephemeral,
      });
    }

    await announceJoinOrLeave(
      interaction,
      `👋 <@${interaction.user.id}> left the queue (was ${POSITION_LABELS[existing.position]}).`,
    );

    const updated = await PickupQueue.findById(queue._id);
    await refreshQueue(interaction, updated);
    return interaction.reply({
      content: 'You have left the pickup queue.',
      flags: MessageFlags.Ephemeral,
    });
  }
}

async function handlePickupSelect(interaction) {
  const messageId = interaction.customId.slice('pickup-position:'.length);
  const position = interaction.values[0];

  if (!POSITIONS.includes(position)) {
    return interaction.reply({
      content: 'That position is invalid.',
      flags: MessageFlags.Ephemeral,
    });
  }

  const queue = await PickupQueue.findOne({
    guildId: interaction.guildId,
    messageId,
    status: 'open',
  });

  if (queue && Date.now() - new Date(queue.createdAt).getTime() >= PICKUP_TIMEOUT_MS) {
    await expirePickupQueues(interaction.client);
    return interaction.update({ content: 'This pickup queue has timed out.', components: [] });
  }

  if (!queue) {
    return interaction.update({
      content: 'This pickup queue is closed or unavailable.',
      components: [],
    });
  }

  const conditions = [
    { $lt: [{ $size: { $ifNull: ['$entries', []] } }, QUEUE_SIZE] },
    {
      $not: [{
        $in: [
          interaction.user.id,
          { $map: { input: { $ifNull: ['$entries', []] }, as: 'entry', in: '$$entry.userId' } },
        ],
      }],
    },
  ];

  conditions.push({
    $lt: [
      { $size: { $filter: { input: { $ifNull: ['$entries', []] }, as: 'entry', cond: { $eq: ['$$entry.position', position] } } } },
      1,
    ],
  });

  const updated = await PickupQueue.findOneAndUpdate(
    { _id: queue._id, status: 'open', $expr: { $and: conditions } },
    {
      $push: {
        entries: {
          userId: interaction.user.id,
          username: interaction.user.username,
          position,
          joinedAt: new Date(),
        },
      },
    },
    { new: true },
  );

  if (!updated) {
    const latest = await PickupQueue.findById(queue._id);
    let reason = 'The queue changed before you could join. Please try again.';
    if (latest?.entries.some(entry => entry.userId === interaction.user.id)) {
      reason = 'You are already in this pickup queue.';
    } else if (latest?.entries.length >= QUEUE_SIZE) {
      reason = `This pickup queue is full (${QUEUE_SIZE}/${QUEUE_SIZE}).`;
    } else if (latest?.entries.filter(entry => entry.position === position).length >= 1) {
      reason = `The ${POSITION_LABELS[position]} spot is already taken (1/1).`;
    }

    return interaction.update({ content: reason, components: [] });
  }

  await announceJoinOrLeave(
    interaction,
    `⚽ <@${interaction.user.id}> joined as ${POSITION_LABELS[position]}!`,
  );

  let finalQueue = updated;
  if (updated.entries.length === QUEUE_SIZE) {
    finalQueue = await completeQueueIfFull(interaction, updated);
  }

  await refreshQueue(interaction, finalQueue);
  return interaction.update({
    content: finalQueue.status === 'completed'
      ? 'You joined the queue! All 3 players are in - the team thread has been created.'
      : `You joined the **${POSITION_LABELS[position]}** queue!`,
    components: [],
  });
}

module.exports = {
  startExpiryWatcher(client) {
    if (this.expiryWatcher) return;
    this.expiryWatcher = setInterval(() => expirePickupQueues(client), 5 * 1000);
    this.expiryWatcher.unref?.();
    expirePickupQueues(client);
  },
  data: new SlashCommandBuilder()
    .setName('pickup')
    .setDescription('Create a randomized pickup queue'),

  async execute(interaction) {
    const member = await interaction.guild.members.fetch(interaction.user.id).catch(() => null);
    if (!member?.roles.cache.has(PICKUP_ROLE_ID)) {
      return interaction.reply({
        content: 'You do not have permission to use this command.',
        flags: MessageFlags.Ephemeral,
      });
    }

    module.exports.startExpiryWatcher(interaction.client);

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    const message = await interaction.channel.send({
      embeds: [
        new EmbedBuilder()
          .setColor(0x5865f2)
          .setTitle('Pickups Queue:')
          .addFields(
            { name: 'Attackers:', value: '-', inline: false },
            { name: 'Midfielders:', value: '-', inline: false },
            { name: 'Defenders:', value: '-', inline: false },
            { name: 'GK:', value: '-', inline: false },
          )
          .setFooter({ text: `Players: 0/${QUEUE_SIZE} • 1 GK • 1 Midfielder • 1 Defender` })
          .setTimestamp(),
      ],
      components: [buildButtons()],
      allowedMentions: { parse: [] },
    });

    try {
      await PickupQueue.create({
        guildId: interaction.guildId,
        channelId: interaction.channelId,
        messageId: message.id,
        createdBy: interaction.user.id,
        status: 'open',
        entries: [],
        teams: [],
      });
    } catch (error) {
      await message.delete().catch(() => {});
      throw error;
    }

    return interaction.editReply('Pickup queue created! It needs 3 players: 1 goalkeeper, 1 midfielder, and 1 defender. The queue times out after 20 minutes.');
  },

  handleButton: handlePickupButton,
  handleSelect: handlePickupSelect,
};
