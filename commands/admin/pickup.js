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
// Temporary test mode: 2 goalkeepers + 1 midfielder/defender.
const TEST_MODE = true;
const QUEUE_SIZE = TEST_MODE ? 3 : 8;
const POSITIONS = TEST_MODE
  ? ['Midfielder/Defender', 'GK']
  : ['Attacker', 'Midfielder/Defender', 'GK'];
const POSITION_LABELS = {
  Attacker: 'Attacker',
  'Midfielder/Defender': 'Midfielder/Defender',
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
  const midfielders = shuffle(entries.filter(entry => entry.position === 'Midfielder/Defender'));

  if (TEST_MODE) {
    if (entries.length !== 3 || goalkeepers.length !== 2 || midfielders.length !== 1 || attackers.length !== 0) {
      throw new Error('Test pickups require exactly 2 goalkeepers and 1 midfielder/defender.');
    }

    // Each team gets one goalkeeper; the single outfield player is randomly assigned.
    const midfieldTeam = Math.random() < 0.5 ? 0 : 1;
    return [
      { teamNumber: 1, entries: shuffle([goalkeepers[0], ...(midfieldTeam === 0 ? [midfielders[0]] : [])]) },
      { teamNumber: 2, entries: shuffle([goalkeepers[1], ...(midfieldTeam === 1 ? [midfielders[0]] : [])]) },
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
    .setTitle('Pickups Queue:')
    .addFields(
      { name: 'Attackers:', value: list('Attacker'), inline: false },
      { name: 'Midfielders/Defenders:', value: list('Midfielder/Defender'), inline: false },
      { name: 'GK:', value: list('GK'), inline: false },
    )
    .setFooter({
      text: queue.status === 'completed'
        ? 'Teams generated • Queue closed'
        : `Players: ${queue.entries.length}/${QUEUE_SIZE} • Goalkeepers: ${queue.entries.filter(entry => entry.position === 'GK').length}/2`,
    })
    .setTimestamp();

  return embed;
}

function buildTeamsEmbed(teams) {
  const formatTeam = team => {
    const attackers = team.entries.filter(entry => entry.position === 'Attacker');
    const midfielders = team.entries.filter(entry => entry.position === 'Midfielder/Defender');
    const goalkeeper = team.entries.find(entry => entry.position === 'GK');
    return [
      '**ATTACKERS**',
      attackers.map(entry => `<@${entry.userId}>`).join('\n') || '-',
      '',
      '**MIDFIELDERS / DEFENDERS**',
      midfielders.map(entry => `<@${entry.userId}>`).join('\n') || '-',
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
      { name: '🔴 Team 2', value: formatTeam(teams[1]), inline: true },
    )
    .setFooter({ text: TEST_MODE ? 'Test mode • 3 players total' : 'Randomly assigned • 4 players per team' })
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

    await channel.send({
      embeds: [buildTeamsEmbed(completed.teams)],
      allowedMentions: { parse: [] },
    });
    return completed;
  }

  return PickupQueue.findById(queue._id);
}

async function handlePickupButton(interaction) {
  const queue = await PickupQueue.findOne({
    guildId: interaction.guildId,
    messageId: interaction.message.id,
  });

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
        ...(TEST_MODE ? [] : [
          { label: 'Attacker', value: 'Attacker', description: 'Join the attackers queue' },
        ]),
        { label: 'Midfielder/Defender', value: 'Midfielder/Defender', description: 'Join the midfielders/defenders queue' },
        { label: 'Goalkeeper', value: 'GK', description: 'Maximum of 2 goalkeepers, one per team' },
      );

    return interaction.reply({
      content: TEST_MODE
        ? 'Test mode: choose Goalkeeper or Midfielder/Defender.'
        : 'What position do you want to play?',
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

  if (position === 'GK') {
    conditions.push({
      $lt: [
        { $size: { $filter: { input: { $ifNull: ['$entries', []] }, as: 'entry', cond: { $eq: ['$$entry.position', 'GK'] } } } },
        2,
      ],
    });
  } else if (position === 'Attacker') {
    conditions.push({
      $lt: [
        { $size: { $filter: { input: { $ifNull: ['$entries', []] }, as: 'entry', cond: { $eq: ['$$entry.position', 'Attacker'] } } } },
        4,
      ],
    });
  } else {
    conditions.push({
      $lt: [
        { $size: { $filter: { input: { $ifNull: ['$entries', []] }, as: 'entry', cond: { $eq: ['$$entry.position', 'Midfielder/Defender'] } } } },
        TEST_MODE ? 1 : 4,
      ],
    });
  }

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
    } else if (position === 'GK' && latest?.entries.filter(entry => entry.position === 'GK').length >= 2) {
      reason = 'Both goalkeeper spots are already taken (2/2).';
    } else if (position === 'Attacker' && latest?.entries.filter(entry => entry.position === 'Attacker').length >= 4) {
      reason = 'The attacker spots are full. A 4v4 needs at least two midfielders/defenders.';
    } else if (position === 'Midfielder/Defender' && latest?.entries.filter(entry => entry.position === 'Midfielder/Defender').length >= (TEST_MODE ? 1 : 4)) {
      reason = TEST_MODE
        ? 'The midfielder/defender spot is already taken (1/1) in test mode.'
        : 'The midfielder/defender spots are full. A 4v4 needs at least two attackers.';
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
      ? TEST_MODE
        ? 'You joined the queue! All 3 test players are in - teams have been randomly generated.'
        : 'You joined the queue! The 8 players are in - teams have been randomly generated.'
      : `You joined the **${POSITION_LABELS[position]}** queue!`,
    components: [],
  });
}

module.exports = {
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

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    const message = await interaction.channel.send({
      embeds: [
        new EmbedBuilder()
          .setColor(0x5865f2)
          .setTitle('Pickups Queue:')
          .addFields(
            { name: 'Attackers:', value: '-', inline: false },
            { name: 'Midfielders/Defenders:', value: '-', inline: false },
            { name: 'GK:', value: '-', inline: false },
          )
          .setFooter({ text: `Players: 0/${QUEUE_SIZE} • Goalkeepers: 0/2` })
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

    return interaction.editReply(TEST_MODE
      ? 'Pickup test queue created! It will start at 3 players: 2 goalkeepers and 1 midfielder/defender.'
      : 'Pickup queue created!');
  },

  handleButton: handlePickupButton,
  handleSelect: handlePickupSelect,
};
