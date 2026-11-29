const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
} = require('discord.js');
const PlayerLoan = require('../models/playerLoan');
const GameweekState = require('../models/gameweekState');
const Teams = require('../models/teams');
const { withRosterSlot } = require('./roster');
const { recordTeamRelease, recordTeamSigning } = require('./transferHistory');

const FREE_AGENT_ROLE_ID = '1374495332846669956';
const LOAN_OFFER_LIFETIME_MS = 24 * 60 * 60 * 1000;
const LOANS_CHANNEL_ID = '1576704752396411091';
const LOAN_ACCEPT_EMOJI = '👍';
const LOAN_DECLINE_EMOJI = '👎';
const activatingLoans = new Set();

function loanButtons(loanId) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`loan_accept:${loanId}`)
      .setLabel('Accept Loan')
      .setStyle(ButtonStyle.Success),
    new ButtonBuilder()
      .setCustomId(`loan_decline:${loanId}`)
      .setLabel('Decline')
      .setStyle(ButtonStyle.Danger),
  );
}

async function notifyLoanParties(client, loan, content, disableButtons = false) {
  const recipients = [
    {
      userId: loan.playerId,
      messageId: loan.playerDmMessageId,
      channelId: loan.playerDmChannelId,
      accepted: loan.playerAccepted,
    },
    {
      userId: loan.destinationChairmanId,
      messageId: loan.chairmanDmMessageId,
      channelId: loan.chairmanDmChannelId,
      accepted: loan.chairmanAccepted,
    },
  ];

  for (const recipient of recipients) {
    if (!recipient.messageId || !recipient.channelId) continue;
    try {
      const user = await client.users.fetch(recipient.userId);
      const dm = await user.createDM();
      const message = await dm.messages.fetch(recipient.messageId);
      await message.edit({
        content,
        components: (disableButtons || recipient.accepted)
          ? []
          : [loanButtons(loan._id.toString())],
        allowedMentions: { parse: [] },
      });
    } catch (error) {
      console.error(`Could not update loan DM for ${recipient.userId}:`, error.message);
    }
  }
}


async function sendLoanStatusDMs(client, loan, statusText) {
  for (const userId of new Set([loan.initiatedBy, loan.destinationChairmanId, loan.playerId])) {
    try {
      const user = await client.users.fetch(userId);
      await user.send({ content: statusText, allowedMentions: { parse: [] } });
    } catch (error) {
      console.error(`Could not send loan status DM to ${userId}:`, error.message);
    }
  }
}

async function handleLoanReaction(reaction, user, client) {
  if (user.bot || reaction.message.channelId !== LOANS_CHANNEL_ID) return;
  if (reaction.partial) await reaction.fetch();
  if (reaction.message.partial) await reaction.message.fetch();
  const loan = await PlayerLoan.findOne({
    guildId: reaction.message.guildId,
    loansChannelMessageId: reaction.message.id,
    status: 'pending',
  });
  if (!loan) return;

  if (Date.now() >= loan.expiresAt.getTime()) {
    loan.status = 'expired';
    await loan.save();
    await reaction.message.edit({
      content: `${reaction.message.content}\\n\\n**EXPIRED:** This offer expired after 1 day. No team roles were changed.`,
      allowedMentions: { parse: [] },
    }).catch(() => {});
    await reaction.message.reactions.removeAll().catch(() => {});
    await sendLoanStatusDMs(client, loan, `The loan offer for <@${loan.playerId}> between **${loan.originTeamName}** and **${loan.destinationTeamName}** has expired. No team roles were changed.`);
    return;
  }

  const isPlayer = user.id === loan.playerId;
  const isChairman = user.id === loan.destinationChairmanId;
  if (!isPlayer && !isChairman) {
    await reaction.users.remove(user.id).catch(() => {});
    return;
  }

  const isAccept = reaction.emoji.name === LOAN_ACCEPT_EMOJI;
  const isDecline = reaction.emoji.name === LOAN_DECLINE_EMOJI;
  if (!isAccept && !isDecline) return;

  if (isDecline) {
    const declined = await PlayerLoan.findOneAndUpdate(
      { _id: loan._id, status: 'pending' },
      { $set: { status: 'declined' } },
      { new: true }
    );
    if (!declined) return;
    await reaction.message.edit({
      content: `${reaction.message.content}\\n\\n**DECLINED** by <@${user.id}>. No team roles were changed.`,
      allowedMentions: { parse: [] },
    });
    await reaction.message.reactions.removeAll().catch(() => {});
    await sendLoanStatusDMs(client, declined, `The loan offer for <@${declined.playerId}> between **${declined.originTeamName}** and **${declined.destinationTeamName}** was declined by <@${user.id}>. No team roles were changed.`);
    return;
  }

  const field = isPlayer ? 'playerAccepted' : 'chairmanAccepted';
  await PlayerLoan.updateOne({ _id: loan._id, status: 'pending' }, { $set: { [field]: true } });
  const updated = await PlayerLoan.findById(loan._id);
  if (!updated || updated.status !== 'pending') return;

  if (updated.playerAccepted && updated.chairmanAccepted) {
    const result = await activateLoan(updated, client);
    if (result.ok) {
      await reaction.message.edit({
        content: `${reaction.message.content}\\n\\n**ACTIVE:** Both required parties accepted. The loan is now active.`,
        allowedMentions: { parse: [] },
      });
      await sendLoanStatusDMs(client, updated, `The loan for <@${updated.playerId}> from **${updated.originTeamName}** to **${updated.destinationTeamName}** has been accepted by both parties and is now ACTIVE for ${updated.durationWeeks} gameweek(s).`);
    } else {
      await reaction.message.edit({
        content: `${reaction.message.content}\\n\\n**ACTIVATION FAILED:** ${result.message} Please contact league administration.`,
        allowedMentions: { parse: [] },
      });
      await sendLoanStatusDMs(client, updated, `Both parties accepted the loan for <@${updated.playerId}>, but activation failed: ${result.message}. Contact league administration.`);
    }
    await reaction.message.reactions.removeAll().catch(() => {});
    return;
  }

  await reaction.message.edit({
    content: `${reaction.message.content}\\n\\n**Responses:** Player: ${updated.playerAccepted ? 'Accepted' : 'Pending'} | Destination chairman: ${updated.chairmanAccepted ? 'Accepted' : 'Pending'}`,
    allowedMentions: { parse: [] },
  });
  await sendLoanStatusDMs(client, updated, `Loan offer status for <@${updated.playerId}>: ${updated.playerAccepted ? 'Player accepted.' : 'Player pending.'} ${updated.chairmanAccepted ? 'Destination chairman accepted.' : 'Destination chairman pending.'} Both must accept before the loan starts.`);
}


async function expirePendingLoanOffers(client) {
  const expired = await PlayerLoan.find({
    status: 'pending',
    expiresAt: { $lte: new Date() },
  });
  for (const loan of expired) {
    const updated = await PlayerLoan.findOneAndUpdate(
      { _id: loan._id, status: 'pending', expiresAt: { $lte: new Date() } },
      { $set: { status: 'expired' } },
      { new: true }
    );
    if (!updated) continue;
    try {
      const channel = await client.channels.fetch(updated.loansChannelId || LOANS_CHANNEL_ID);
      const message = await channel.messages.fetch(updated.loansChannelMessageId);
      await message.edit({
        content: `${message.content}\\n\\n**EXPIRED:** This offer expired after 1 day. No team roles were changed.`,
        allowedMentions: { parse: [] },
      });
      await message.reactions.removeAll().catch(() => {});
    } catch (error) {
      console.error(`Could not update expired loan offer ${updated._id}:`, error.message);
    }
    await sendLoanStatusDMs(client, updated, `The loan offer for <@${updated.playerId}> between **${updated.originTeamName}** and **${updated.destinationTeamName}** has expired after 1 day. No team roles were changed.`);
  }
}

async function activateLoan(loan, client) {
  const id = loan._id.toString();
  let movedMember = null;
  let movedGuild = null;
  if (activatingLoans.has(id)) return { ok: false, message: 'This loan is already being processed.' };
  activatingLoans.add(id);

  try {
    const claimed = await PlayerLoan.findOneAndUpdate(
      {
        _id: loan._id,
        status: 'pending',
        playerAccepted: true,
        chairmanAccepted: true,
      },
      { $set: { status: 'activating' } },
      { new: true }
    );
    if (!claimed) return { ok: false, message: 'This loan is no longer awaiting approval.' };

    const guild = await client.guilds.fetch(claimed.guildId);
    const member = await guild.members.fetch(claimed.playerId);
    const originRole = await guild.roles.fetch(claimed.originTeamRoleId);
    const destinationRole = await guild.roles.fetch(claimed.destinationTeamRoleId);

    if (!originRole || !destinationRole) {
      throw new Error('The origin or destination team role no longer exists.');
    }
    if (!member.roles.cache.has(claimed.originTeamRoleId)) {
      throw new Error('The player is no longer on the original team.');
    }
    if (member.roles.cache.has(claimed.destinationTeamRoleId)) {
      throw new Error('The player already has the destination team role.');
    }

    const allTeams = await Teams.find().lean();
    const otherTeam = allTeams.find(team =>
      team.roleId !== claimed.originTeamRoleId &&
      team.roleId !== claimed.destinationTeamRoleId &&
      member.roles.cache.has(team.roleId)
    );
    if (otherTeam) throw new Error('The player is currently assigned to another team.');

    const rosterResult = await withRosterSlot(guild, claimed.destinationTeamRoleId, async () => {
      await member.roles.add(claimed.destinationTeamRoleId, 'Accepted player loan');
      try {
        await member.roles.remove(claimed.originTeamRoleId, 'Player loan activated');
        if (member.roles.cache.has(FREE_AGENT_ROLE_ID)) {
          await member.roles.remove(FREE_AGENT_ROLE_ID, 'Player loan activated');
        }
      } catch (error) {
        await member.roles.add(claimed.originTeamRoleId, 'Rolling back failed player loan').catch(() => {});
        await member.roles.remove(claimed.destinationTeamRoleId, 'Rolling back failed player loan').catch(() => {});
        throw error;
      }
    });

    if (!rosterResult.ok) {
      throw new Error(rosterResult.full
        ? `Destination team is full (${rosterResult.count}/16).`
        : 'A roster update is already running for the destination team.');
    }

    movedMember = member;
    movedGuild = guild;

    const currentWeek = await GameweekState.findOneAndUpdate(
      { guildId: claimed.guildId },
      { $setOnInsert: { currentGameweek: 0 } },
      { new: true, upsert: true, setDefaultsOnInsert: true }
    );

    const destinationTeam = await Teams.findOne({ roleId: claimed.destinationTeamRoleId });
    claimed.status = 'active';
    claimed.activatedAt = new Date();
    claimed.startedGameweek = currentWeek.currentGameweek;
    await claimed.save();

    await recordTeamRelease({
      guildId: claimed.guildId,
      playerId: claimed.playerId,
      teamRoleId: claimed.originTeamRoleId,
    }).catch(error => console.error('Could not record loan departure in transfer history:', error));
    if (destinationTeam) {
      await recordTeamSigning({
        guildId: claimed.guildId,
        playerId: claimed.playerId,
        team: destinationTeam,
        signedBy: claimed.initiatedBy,
      }).catch(error => console.error('Could not record loan arrival in transfer history:', error));
    }

    await notifyLoanParties(
      client,
      claimed,
      `Loan request for <@${claimed.playerId}> is **ACTIVE**. The player is now registered to **${claimed.destinationTeamName}** for ${claimed.durationWeeks} gameweek(s). The loan began during gameweek ${claimed.startedGameweek}; it will return after ${claimed.durationWeeks} gameweek completion(s).`,
      true
    );

    return { ok: true, loan: claimed };
  } catch (error) {
    console.error('Failed to activate player loan:', error);
    if (movedMember && movedGuild) {
      await movedMember.roles.add(loan.originTeamRoleId, 'Rolling back failed loan activation').catch(() => {});
      await movedMember.roles.remove(loan.destinationTeamRoleId, 'Rolling back failed loan activation').catch(() => {});
    }
    await PlayerLoan.updateOne(
      { _id: loan._id, status: 'activating' },
      { $set: { status: 'failed' } }
    );
    return { ok: false, message: error.message || 'The loan could not be activated.' };
  } finally {
    activatingLoans.delete(id);
  }
}

async function handleLoanButton(interaction, client) {
  const [action, loanId] = interaction.customId.split(':');
  const loan = await PlayerLoan.findById(loanId);

  if (!loan) {
    return interaction.reply({ content: 'This loan request could not be found.', flags: MessageFlags.Ephemeral });
  }

  const expectedUserId = interaction.user.id === loan.playerId
    ? loan.playerId
    : interaction.user.id === loan.destinationChairmanId
      ? loan.destinationChairmanId
      : null;

  if (!expectedUserId) {
    return interaction.reply({ content: 'You are not one of the people authorized to respond to this loan.', flags: MessageFlags.Ephemeral });
  }

  if (loan.status !== 'pending') {
    return interaction.reply({ content: `This loan request is no longer pending (status: ${loan.status}).`, flags: MessageFlags.Ephemeral });
  }

  if (Date.now() >= loan.expiresAt.getTime()) {
    loan.status = 'expired';
    await loan.save();
    return interaction.update({ content: 'This loan request expired after 1 day.', components: [] });
  }

  if (action === 'loan_decline') {
    const declined = await PlayerLoan.findOneAndUpdate(
      { _id: loan._id, status: 'pending' },
      { $set: { status: 'declined' } },
      { new: true }
    );
    if (!declined) {
      return interaction.reply({ content: 'This loan request has already been answered.', flags: MessageFlags.Ephemeral });
    }
    await interaction.update({ content: 'You declined this loan request. The loan will not go ahead.', components: [] });
    await notifyLoanParties(client, declined, `Loan request for <@${declined.playerId}> was **DECLINED**. No team roles were changed.`, true);
    return;
  }

  const field = interaction.user.id === loan.playerId ? 'playerAccepted' : 'chairmanAccepted';
  await PlayerLoan.updateOne(
    { _id: loan._id, status: 'pending' },
    { $set: { [field]: true } }
  );
  const updated = await PlayerLoan.findById(loan._id);

  if (!updated || updated.status !== 'pending') {
    return interaction.update({ content: 'This loan request has already been processed.', components: [] });
  }

  if (updated.playerAccepted && updated.chairmanAccepted) {
    await interaction.deferUpdate();
    const result = await activateLoan(updated, client);
    if (!result.ok) {
      await interaction.followUp({
        content: `Both parties accepted, but the loan could not be activated: ${result.message} Please contact league administration.`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    await interaction.editReply({
      content: `Both parties accepted. The loan is now active for ${updated.durationWeeks} gameweek(s).`,
      components: [],
    });
    return;
  }

  await interaction.update({
    content: `You accepted the loan. Waiting for the ${field === 'playerAccepted' ? 'destination chairman' : 'player'} to accept.`,
    components: [],
  });
  await notifyLoanParties(
    client,
    updated,
    `Loan request for <@${updated.playerId}>: ${updated.playerAccepted ? 'Player accepted' : 'Player has not accepted'}; ${updated.chairmanAccepted ? 'destination chairman accepted' : 'destination chairman has not accepted'}. Both must accept before the player moves.`,
    false
  );
}

async function returnLoan(loan, guild) {
  const member = await guild.members.fetch(loan.playerId);
  const destinationRole = await guild.roles.fetch(loan.destinationTeamRoleId);
  const originRole = await guild.roles.fetch(loan.originTeamRoleId);
  if (!destinationRole || !originRole) {
    throw new Error('The origin or destination team role no longer exists.');
  }
  if (!member.roles.cache.has(loan.destinationTeamRoleId)) {
    throw new Error('The player is no longer on the loan destination team.');
  }

  const result = await withRosterSlot(
    guild,
    loan.originTeamRoleId,
    async () => {
      await member.roles.add(loan.originTeamRoleId, 'Player loan completed; returning to original team');
      try {
        await member.roles.remove(loan.destinationTeamRoleId, 'Player loan completed');
      } catch (error) {
        await member.roles.remove(loan.originTeamRoleId, 'Rolling back failed loan return').catch(() => {});
        throw error;
      }
    },
    { excludeLoanId: loan._id }
  );

  if (!result.ok) {
    throw new Error(result.full
      ? `Original team is unexpectedly full (${result.count}/16); return slot reservation was not available.`
      : 'A roster update is already running for the original team.');
  }

  loan.status = 'completed';
  loan.returnedAt = new Date();
  try {
    await loan.save();
  } catch (error) {
    await member.roles.add(loan.destinationTeamRoleId, 'Rolling back failed loan completion').catch(() => {});
    await member.roles.remove(loan.originTeamRoleId, 'Rolling back failed loan completion').catch(() => {});
    throw error;
  }

  await recordTeamRelease({
    guildId: loan.guildId,
    playerId: loan.playerId,
    teamRoleId: loan.destinationTeamRoleId,
  }).catch(error => console.error('Could not record loan departure in transfer history:', error));
  const originTeam = await Teams.findOne({ roleId: loan.originTeamRoleId });
  if (originTeam) {
    await recordTeamSigning({
      guildId: loan.guildId,
      playerId: loan.playerId,
      team: originTeam,
      signedBy: loan.initiatedBy,
    }).catch(error => console.error('Could not record loan return in transfer history:', error));
  }
  return result.count;
}

async function completeGameweek(guild, actorId) {
  const state = await GameweekState.findOneAndUpdate(
    { guildId: guild.id },
    {
      $inc: { currentGameweek: 1 },
      $set: { updatedBy: actorId },
    },
    { new: true, upsert: true, setDefaultsOnInsert: true }
  );

  const currentGameweek = state.currentGameweek;
  const dueLoans = await PlayerLoan.find({
    guildId: guild.id,
    status: 'active',
    $expr: {
      $lte: [
        { $add: ['$startedGameweek', '$durationWeeks'] },
        currentGameweek,
      ],
    },
  }).sort({ activatedAt: 1 });

  const returned = [];
  const failed = [];
  for (const loan of dueLoans) {
    try {
      await returnLoan(loan, guild);
      returned.push(loan);
    } catch (error) {
      console.error(`Could not return loan ${loan._id}:`, error);
      failed.push({ loan, reason: error.message });
    }
  }

  return { currentGameweek, returned, failed };
}

module.exports = {
  LOAN_OFFER_LIFETIME_MS,
  loanButtons,
  activateLoan,
  handleLoanButton,
  completeGameweek,
  handleLoanReaction,
  expirePendingLoanOffers,
};
