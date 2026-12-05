const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
  EmbedBuilder,
} = require('discord.js');
const PlayerLoan = require('../models/playerLoan');
const GameweekState = require('../models/gameweekState');
const Teams = require('../models/teams');
const { withRosterSlot, getRosterCount } = require('./roster');
const { recordTeamRelease, recordTeamSigning, recordTeamLoan, completeTeamLoan } = require('./transferHistory');

const FREE_AGENT_ROLE_ID = '1374495332846669956';
const LOAN_OFFER_LIFETIME_MS = 24 * 60 * 60 * 1000;
const LOANS_CHANNEL_ID = '1576704752396411091';
const TRANSACTIONS_CHANNEL_ID = '1374495742151884810';
const activatingLoans = new Set();
const completingGameweeks = new Set();

function formatTeamEmoji(team) {
  const raw = String(team?.emoji || '').trim();
  if (!raw) return '';
  if (/^<a?:[a-zA-Z0-9_]+:\d+>$/.test(raw)) return raw;
  if (/^\d{15,22}$/.test(raw)) {
    const name = String(team?.name || 'team').toLowerCase().replace(/[^a-z0-9_]/g, '') || 'team';
    return `<:${name}:${raw}>`;
  }
  return raw;
}

function loanProgress(loan) {
  const playerDeclined = loan.status === 'declined' && loan.declinedBy === loan.playerId;
  const chairmanDeclined = loan.status === 'declined' && loan.declinedBy === loan.destinationChairmanId;
  const playerMark = playerDeclined ? '❌' : loan.playerAccepted ? '✅' : '➖';
  const chairmanMark = chairmanDeclined ? '❌' : loan.chairmanAccepted ? '✅' : '➖';
  return [
    {
      name: 'Approval progress - Player',
      value: `${playerMark} <@${loan.playerId}> - ${playerDeclined ? 'Declined' : loan.playerAccepted ? 'Accepted' : 'Waiting'}`,
      inline: false,
    },
    {
      name: 'Approval progress - Destination chairman',
      value: `${chairmanMark} <@${loan.destinationChairmanId}> - ${chairmanDeclined ? 'Declined' : loan.chairmanAccepted ? 'Accepted' : 'Waiting'}`,
      inline: false,
    },
  ];
}


async function getGameweekState(guildId) {
  return GameweekState.findOneAndUpdate(
    { guildId },
    { $setOnInsert: { currentGameweek: 0, loansEnabled: false } },
    { new: true, upsert: true, setDefaultsOnInsert: true }
  );
}

async function areLoansEnabled(guildId) {
  const state = await getGameweekState(guildId);
  return state.loansEnabled === true;
}

async function setLoansEnabled(guildId, enabled, actorId) {
  return GameweekState.findOneAndUpdate(
    { guildId },
    {
      $set: { loansEnabled: enabled, updatedBy: actorId },
      $setOnInsert: { currentGameweek: 0 },
    },
    { new: true, upsert: true, setDefaultsOnInsert: true }
  );
}

async function updateLoanPublicMessage(client, loan, title, statusNote) {
  if (!loan.loansChannelMessageId) return;
  try {
    const channel = await client.channels.fetch(loan.loansChannelId || LOANS_CHANNEL_ID);
    const message = await channel.messages.fetch(loan.loansChannelMessageId);
    await message.edit({
      embeds: [await buildLoanEmbed(loan, client, { title, statusNote })],
      components: [],
      allowedMentions: { parse: [] },
    });
  } catch (error) {
    console.error(`Could not update deadline notice for loan ${loan._id}:`, error.message);
  }
}

async function disableLoans(client, guild, actorId) {
  // Close the window first so no new offer can be created or accepted.
  await setLoansEnabled(guild.id, false, actorId);

  // Only pending offers are cancelled. Loans that were already activated remain
  // active on their destination teams and continue their normal duration.
  const pending = await PlayerLoan.find({ guildId: guild.id, status: 'pending' });
  const expired = [];
  for (const loan of pending) {
    const updated = await PlayerLoan.findOneAndUpdate(
      { _id: loan._id, status: 'pending' },
      { $set: { status: 'expired' } },
      { new: true }
    );
    if (!updated) continue;
    expired.push(updated);
    await updateLoanPublicMessage(
      client,
      updated,
      'LOAN DEADLINE HIT',
      'The loan deadline has hit. This offer is closed and can no longer be accepted. No team roles were changed.'
    );
    await sendLoanStatusDMs(
      client,
      updated,
      `The loan deadline has hit for the offer involving <@${updated.playerId}> between **${updated.originTeamName}** and **${updated.destinationTeamName}**. The offer is closed and cannot be accepted. No team roles were changed.`
    );
  }

  const activeCount = await PlayerLoan.countDocuments({ guildId: guild.id, status: 'active' });
  return { expired, activeCount };
}
async function buildLoanEmbed(loan, client, options = {}) {
  const originTeam = await Teams.findOne({ roleId: loan.originTeamRoleId }).lean();
  const destinationTeam = await Teams.findOne({ roleId: loan.destinationTeamRoleId }).lean();
  const originLabel = `${formatTeamEmoji(originTeam)} ${originTeam?.name || loan.originTeamName}`.trim();
  const destinationLabel = `${formatTeamEmoji(destinationTeam)} ${destinationTeam?.name || loan.destinationTeamName}`.trim();
  const expiresUnix = loan.expiresAt ? Math.floor(new Date(loan.expiresAt).getTime() / 1000) : null;
  const embed = new EmbedBuilder()
    .setColor(loan.status === 'active' || loan.status === 'completed' ? 0x2ecc71 : loan.status === 'declined' || loan.status === 'expired' || loan.status === 'failed' || loan.status === 'cancelled' ? 0xe74c3c : 0x3498db)
    .setTitle(options.title || `${originTeam?.name || loan.originTeamName} → ${destinationTeam?.name || loan.destinationTeamName}`.slice(0, 256))
    .setDescription(options.description || 'Loan details and approval progress.')
    .addFields(
      { name: 'Player', value: `<@${loan.playerId}>`, inline: true },
      { name: 'Duration', value: `${loan.durationWeeks} gameweek${loan.durationWeeks === 1 ? '' : 's'}`, inline: true },
      { name: 'Loan route', value: `**${originLabel}** → **${destinationLabel}**`, inline: false },
      { name: 'Origin chairman', value: `<@${loan.initiatedBy}>`, inline: true },
      { name: 'Destination chairman', value: `<@${loan.destinationChairmanId}>`, inline: true },
      ...loanProgress(loan),
    )
    .setFooter({ text: options.statusNote || (loan.status === 'pending' ? 'The player stays with the origin team until both approvals are received.' : `Loan status: ${loan.status.toUpperCase()}`) })
    .setTimestamp(new Date());
  if (expiresUnix && loan.status === 'pending') {
    embed.addFields({ name: 'Offer expires', value: `<t:${expiresUnix}:F> (<t:${expiresUnix}:R>)`, inline: false });
  }
  // Keep the route in the embed title as plain club names; custom emoji mentions
  // are not reliably rendered in embed author/title metadata.

  return embed;
}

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
      await user.send({ embeds: [await buildLoanEmbed(loan, client, { title: 'LOAN STATUS UPDATE', description: statusText })], allowedMentions: { parse: [] } });
    } catch (error) {
      console.error(`Could not send loan status DM to ${userId}:`, error.message);
    }
  }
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
      await message.edit({ embeds: [await buildLoanEmbed(updated, client, { title: 'LOAN OFFER EXPIRED', statusNote: 'This offer expired after 24 hours. No team roles were changed.' })], allowedMentions: { parse: [] } });
      await message.edit({ components: [] }).catch(() => {});
    } catch (error) {
      console.error(`Could not update expired loan offer ${updated._id}:`, error.message);
    }
    await sendLoanStatusDMs(client, updated, `The loan offer for <@${updated.playerId}> between **${updated.originTeamName}** and **${updated.destinationTeamName}** has expired after 1 day. No team roles were changed.`);
  }
}

async function postLoanTransaction(client, loan) {
  try {
    const channel = await client.channels.fetch(TRANSACTIONS_CHANNEL_ID);
    if (!channel?.isTextBased() || !channel.send) {
      throw new Error('Transactions channel is unavailable or not text-based.');
    }

    const originTeam = await Teams.findOne({ roleId: loan.originTeamRoleId }).lean();
    const destinationTeam = await Teams.findOne({ roleId: loan.destinationTeamRoleId }).lean();
    const oldClub = `${formatTeamEmoji(originTeam)} ${originTeam?.name || loan.originTeamName}`.trim();
    const newClub = `${formatTeamEmoji(destinationTeam)} ${destinationTeam?.name || loan.destinationTeamName}`.trim();
    const duration = `${loan.durationWeeks} gameweek${loan.durationWeeks === 1 ? '' : 's'}`;

    const embed = new EmbedBuilder()
      .setColor(0x2ecc71)
      .setTitle('PLAYER LOAN CONFIRMED')
      .setDescription(`<@${loan.playerId}> has officially transferred on loan to **${newClub}**.`)
      .addFields(
        { name: 'Player', value: `<@${loan.playerId}>`, inline: true },
        { name: 'Old club', value: oldClub || loan.originTeamName, inline: true },
        { name: 'New club', value: newClub || loan.destinationTeamName, inline: true },
        { name: 'Transfer', value: `**${oldClub || loan.originTeamName}** → **${newClub || loan.destinationTeamName}**`, inline: false },
        { name: 'Command used by', value: `<@${loan.initiatedBy}>`, inline: true },
        { name: 'Loan duration', value: duration, inline: true },
      )
      .setTimestamp(new Date());

    await channel.send({ embeds: [embed], allowedMentions: { parse: [] } });
  } catch (error) {
    console.error(`Could not post transaction for activated loan ${loan._id}:`, error);
  }
}

async function activateLoan(loan, client) {
  const id = loan._id.toString();
  let movedMember = null;
  let movedGuild = null;
  if (activatingLoans.has(id)) return { ok: false, message: 'This loan is already being processed.' };
  activatingLoans.add(id);

  try {
    if (!(await areLoansEnabled(loan.guildId))) {
      return { ok: false, message: 'Wait until loans are permitted, which is when all teams have played their matches for this gameweek.' };
    }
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
    if (!(await areLoansEnabled(claimed.guildId))) {
      await PlayerLoan.updateOne({ _id: claimed._id, status: 'activating' }, { $set: { status: 'expired' } });
      return { ok: false, message: 'Loan deadline hit. Loans are no longer permitted for this gameweek.' };
    }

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

    // Pending offers do not count toward the loan limits. This loan has already
    // moved to "activating", so count active/activating loans and exclude itself.
    // Counting "activating" also reserves capacity while another approval is processing.
    const loanLimitStatuses = { $in: ['active', 'activating'] };
    const [incomingLoans, outgoingLoans] = await Promise.all([
      PlayerLoan.countDocuments({
        guildId: claimed.guildId,
        destinationTeamRoleId: claimed.destinationTeamRoleId,
        status: loanLimitStatuses,
        _id: { $ne: claimed._id },
      }),
      PlayerLoan.countDocuments({
        guildId: claimed.guildId,
        originTeamRoleId: claimed.originTeamRoleId,
        status: loanLimitStatuses,
        _id: { $ne: claimed._id },
      }),
    ]);

    if (incomingLoans >= 3) {
      throw new Error(`Loan limit reached: ${claimed.destinationTeamName} already has 3 loaned-in players. This loan cannot be activated.`);
    }
    if (outgoingLoans >= 3) {
      throw new Error(`Loan limit reached: ${claimed.originTeamName} already has 3 players loaned out. This loan cannot be activated.`);
    }

    // Both clubs must have at most 15 rostered players before the loan can activate.
    // Active outgoing loans remain part of their original club's roster count.
    const [originCount, destinationCount] = await Promise.all([
      getRosterCount(guild, claimed.originTeamRoleId, claimed._id),
      getRosterCount(guild, claimed.destinationTeamRoleId, claimed._id),
    ]);
    if (originCount > 15) {
      throw new Error(`Loan failed: ${claimed.originTeamName} has the maximum number of players (${originCount}/16).`);
    }
    if (destinationCount > 15) {
      throw new Error(`Loan failed: ${claimed.destinationTeamName} has the maximum number of players (${destinationCount}/16).`);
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

    if (!(await areLoansEnabled(claimed.guildId))) {
      throw new Error('Loan deadline hit. Loans are no longer permitted for this gameweek.');
    }

    const destinationTeam = await Teams.findOne({ roleId: claimed.destinationTeamRoleId });
    claimed.status = 'active';
    claimed.activatedAt = new Date();
    claimed.startedGameweek = currentWeek.currentGameweek;
    await claimed.save();

    // Transaction logging must never roll back an otherwise successful loan.
    await postLoanTransaction(client, claimed);
    await recordTeamLoan({
      guildId: claimed.guildId,
      playerId: claimed.playerId,
      loan: claimed,
    }).catch(error => console.error('Could not record loan in transfer history:', error));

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
      `Loan request for <@${claimed.playerId}> is **ACTIVE**. The player is now registered to **${claimed.destinationTeamName}** for ${claimed.durationWeeks} gameweek(s). The loan will return after ${claimed.durationWeeks} gameweek completion(s).`,
      true
    );

    return { ok: true, loan: claimed };
  } catch (error) {
    console.error('Failed to activate player loan:', error);
    if (movedMember && movedGuild) {
      await movedMember.roles.add(loan.originTeamRoleId, 'Rolling back failed loan activation').catch(() => {});
      await movedMember.roles.remove(loan.destinationTeamRoleId, 'Rolling back failed loan activation').catch(() => {});
    }
    const failureStatus = (await areLoansEnabled(loan.guildId).catch(() => true)) ? 'failed' : 'expired';
    await PlayerLoan.updateOne(
      { _id: loan._id, status: 'activating' },
      { $set: { status: failureStatus } }
    );
    return { ok: false, message: error.message || 'The loan could not be activated.' };
  } finally {
    activatingLoans.delete(id);
  }
}

async function recoverInterruptedLoanActivations(client) {
  const interrupted = await PlayerLoan.find({ status: 'activating' }).sort({ createdAt: 1 });
  let recovered = 0;

  for (const loan of interrupted) {
    try {
      const guild = await client.guilds.fetch(loan.guildId);
      let member;
      try {
        member = await guild.members.fetch(loan.playerId);
      } catch (error) {
        if (error.code !== 10007 && error.status !== 404) throw error;
        const state = await getGameweekState(loan.guildId);
        loan.status = 'active';
        loan.activatedAt = loan.activatedAt || new Date();
        loan.startedGameweek = Number.isInteger(loan.startedGameweek) ? loan.startedGameweek : state.currentGameweek;
        await loan.save();
        await notifyLoanParties(client, loan, 'This approved loan was recovered after a bot restart. The player is outside the server; their loan team will be restored when they rejoin.', true);
        recovered++;
        continue;
      }

      if (!member.roles.cache.has(loan.destinationTeamRoleId)) {
        if (!member.roles.cache.has(loan.originTeamRoleId)) {
          throw new Error('The player has neither the origin nor destination team role; automatic recovery was paused.');
        }
        await PlayerLoan.updateOne({ _id: loan._id, status: 'activating' }, { $set: { status: 'pending' } });
        const retry = await PlayerLoan.findById(loan._id);
        const result = retry ? await activateLoan(retry, client) : { ok: false, message: 'Loan record disappeared during recovery.' };
        if (!result.ok) {
          console.error(`Could not resume interrupted loan ${loan._id}: ${result.message}`);
          if (!(await areLoansEnabled(loan.guildId).catch(() => true))) {
            const expired = await PlayerLoan.findOneAndUpdate(
              { _id: loan._id, status: 'pending' },
              { $set: { status: 'expired' } },
              { new: true }
            );
            if (expired) {
              await updateLoanPublicMessage(client, expired, 'LOAN OFFER EXPIRED', 'The loan window closed while the bot was restarting. No team roles were changed.');
              await sendLoanStatusDMs(client, expired, 'This loan offer expired because the loan window closed while the bot was restarting. No team roles were changed.');
            }
          }
        } else recovered++;
        continue;
      }

      if (member.roles.cache.has(loan.originTeamRoleId)) {
        await member.roles.remove(loan.originTeamRoleId, 'Finishing interrupted player loan activation after restart');
      }
      if (member.roles.cache.has(FREE_AGENT_ROLE_ID)) {
        await member.roles.remove(FREE_AGENT_ROLE_ID, 'Finishing interrupted player loan activation after restart');
      }

      const state = await getGameweekState(loan.guildId);
      loan.status = 'active';
      loan.activatedAt = loan.activatedAt || new Date();
      loan.startedGameweek = Number.isInteger(loan.startedGameweek) ? loan.startedGameweek : state.currentGameweek;
      await loan.save();

      await postLoanTransaction(client, loan);
      await recordTeamLoan({ guildId: loan.guildId, playerId: loan.playerId, loan }).catch(error =>
        console.error('Could not record recovered loan in transfer history:', error)
      );
      await recordTeamRelease({ guildId: loan.guildId, playerId: loan.playerId, teamRoleId: loan.originTeamRoleId }).catch(error =>
        console.error('Could not record recovered loan departure in transfer history:', error)
      );
      const destinationTeam = await Teams.findOne({ roleId: loan.destinationTeamRoleId });
      if (destinationTeam) {
        await recordTeamSigning({ guildId: loan.guildId, playerId: loan.playerId, team: destinationTeam, signedBy: loan.initiatedBy }).catch(error =>
          console.error('Could not record recovered loan arrival in transfer history:', error)
        );
      }
      await notifyLoanParties(client, loan, 'This loan activation was safely completed after a bot restart. The player is registered to the destination team and the original duration is preserved.', true);
      recovered++;
    } catch (error) {
      console.error(`Loan restart recovery paused for ${loan._id}:`, error);
    }
  }

  console.log(`Loan restart recovery finished: ${recovered}/${interrupted.length} interrupted loan(s) recovered.`);
  return recovered;
}

async function handleLoanButton(interaction, client) {
  const [action, loanId] = interaction.customId.split(':');
  const loan = await PlayerLoan.findById(loanId);

  if (!loan) {
    return interaction.reply({ content: 'This loan offer could not be found.', flags: MessageFlags.Ephemeral });
  }

  if (interaction.channelId !== loan.loansChannelId || interaction.message.id !== loan.loansChannelMessageId) {
    return interaction.reply({ content: 'These buttons are not attached to the official loan offer.', flags: MessageFlags.Ephemeral });
  }

  const isPlayer = interaction.user.id === loan.playerId;
  const isDestinationChairman = interaction.user.id === loan.destinationChairmanId;
  if (!isPlayer && !isDestinationChairman) {
    return interaction.reply({ content: 'Only people involved in this loan offer can respond.', flags: MessageFlags.Ephemeral });
  }

  if (loan.status !== 'pending') {
    return interaction.reply({ content: `This loan offer is no longer pending (status: ${loan.status}).`, flags: MessageFlags.Ephemeral });
  }

  if (!(await areLoansEnabled(loan.guildId))) {
    return interaction.reply({ content: 'Loan deadline hit. Wait until loans are permitted, which is when all teams have played their matches for this gameweek.', flags: MessageFlags.Ephemeral });
  }

  if (Date.now() >= loan.expiresAt.getTime()) {
    const expired = await PlayerLoan.findOneAndUpdate(
      { _id: loan._id, status: 'pending' },
      { $set: { status: 'expired' } },
      { new: true }
    );
    await interaction.update({ embeds: [await buildLoanEmbed(expired || loan, client, { title: 'LOAN OFFER EXPIRED', statusNote: 'This offer expired after 24 hours. No team roles were changed.' })], components: [], allowedMentions: { parse: [] } });
    if (expired) await sendLoanStatusDMs(client, expired, `The loan offer for <@${expired.playerId}> between **${expired.originTeamName}** and **${expired.destinationTeamName}** has expired. No team roles were changed.`);
    return;
  }

  const field = isPlayer ? 'playerAccepted' : 'chairmanAccepted';
  if (loan[field]) {
    return interaction.reply({ content: 'You have already accepted this loan offer.', flags: MessageFlags.Ephemeral });
  }

  if (action === 'loan_decline') {
    const declined = await PlayerLoan.findOneAndUpdate(
      { _id: loan._id, status: 'pending' },
      { $set: { status: 'declined', declinedBy: interaction.user.id } },
      { new: true }
    );
    if (!declined) {
      return interaction.reply({ content: 'This loan offer has already been answered.', flags: MessageFlags.Ephemeral });
    }
    await interaction.update({ embeds: [await buildLoanEmbed(declined, client, { title: 'LOAN OFFER DECLINED', statusNote: `Declined by ${interaction.user.username}. No team roles were changed.` })], components: [], allowedMentions: { parse: [] } });
    await sendLoanStatusDMs(client, declined, `The loan offer for <@${declined.playerId}> between **${declined.originTeamName}** and **${declined.destinationTeamName}** was declined by <@${interaction.user.id}>. No team roles were changed.`);
    return;
  }

  const accepted = await PlayerLoan.findOneAndUpdate(
    { _id: loan._id, status: 'pending', [field]: false },
    { $set: { [field]: true } },
    { new: true }
  );
  if (!accepted) {
    return interaction.reply({ content: 'Your response was already recorded, or this offer has been processed.', flags: MessageFlags.Ephemeral });
  }

  if (accepted.playerAccepted && accepted.chairmanAccepted) {
    await interaction.deferUpdate();
    const result = await activateLoan(accepted, client);
    if (!result.ok) {
      await interaction.editReply({ embeds: [await buildLoanEmbed(accepted, client, { title: 'LOAN ACTIVATION FAILED', statusNote: `${result.message} Please contact league administration.` })], components: [], allowedMentions: { parse: [] } });
      await sendLoanStatusDMs(client, accepted, `both clubs accepted the loan for <@${accepted.playerId}>, but activation failed: ${result.message}. Contact league administration.`);
      return;
    }
    await interaction.editReply({ embeds: [await buildLoanEmbed(result.loan, client, { title: 'LOAN NOW ACTIVE', statusNote: `Both clubs have approved the loan. The loan is active for ${result.loan.durationWeeks} gameweek(s).` })], components: [], allowedMentions: { parse: [] } });
    await sendLoanStatusDMs(client, result.loan, `The loan for <@${result.loan.playerId}> from **${result.loan.originTeamName}** to **${result.loan.destinationTeamName}** has been accepted by both clubs and is now active for ${result.loan.durationWeeks} gameweek(s).`);
    return;
  }

  await interaction.update({ embeds: [await buildLoanEmbed(accepted, client, { title: 'PLAYER LOAN OFFER' })], components: [loanButtons(loanId)], allowedMentions: { parse: [] } });
  await interaction.followUp({
    content: `Your acceptance has been recorded. Waiting for the ${field === 'playerAccepted' ? 'destination chairman' : 'player'} to respond.`,
    flags: MessageFlags.Ephemeral,
  });
  await sendLoanStatusDMs(client, accepted, `Loan offer status for <@${accepted.playerId}>: ${accepted.playerAccepted ? 'Player accepted.' : 'Player pending.'} ${accepted.chairmanAccepted ? 'Destination chairman accepted.' : 'Destination chairman pending.'} Both must accept before the loan starts.`);
}

async function cancelLoan(loan, guild, cancelledBy) {
  if (!loan || loan.status !== 'active') {
    throw new Error('Only an active loan can be cancelled.');
  }

  const member = await guild.members.fetch(loan.playerId);
  const originRole = await guild.roles.fetch(loan.originTeamRoleId);
  const destinationRole = await guild.roles.fetch(loan.destinationTeamRoleId);
  if (!originRole || !destinationRole) {
    throw new Error('The origin or destination team role no longer exists.');
  }

  const result = await withRosterSlot(
    guild,
    loan.originTeamRoleId,
    async () => {
      const hadOriginRole = member.roles.cache.has(loan.originTeamRoleId);
      const hadDestinationRole = member.roles.cache.has(loan.destinationTeamRoleId);
      await member.roles.add(loan.originTeamRoleId, `Loan cancelled by league administration (${cancelledBy})`);
      try {
        if (hadDestinationRole) {
          await member.roles.remove(loan.destinationTeamRoleId, 'Loan cancelled; player returned to original team');
        }
      } catch (error) {
        if (!hadOriginRole) {
          await member.roles.remove(loan.originTeamRoleId, 'Rolling back failed loan cancellation').catch(() => {});
        }
        throw error;
      }
    },
    { excludeLoanId: loan._id }
  );

  if (!result.ok) {
    throw new Error(result.full
      ? `Original team is unexpectedly full (${result.count}/16); cancellation could not return the player.`
      : 'A roster update is already running for the original team.');
  }

  loan.status = 'cancelled';
  loan.returnedAt = new Date();
  loan.cancelledBy = cancelledBy;
  try {
    await loan.save();
  } catch (error) {
    await member.roles.add(loan.destinationTeamRoleId, 'Rolling back failed loan cancellation').catch(() => {});
    await member.roles.remove(loan.originTeamRoleId, 'Rolling back failed loan cancellation').catch(() => {});
    throw error;
  }

  await completeTeamLoan({
    guildId: loan.guildId,
    playerId: loan.playerId,
    loanId: loan._id,
    returnedAt: loan.returnedAt,
  }).catch(error => console.error('Could not update cancelled loan history:', error));

  return result.count;
}

async function returnLoan(loan, guild) {
  const member = await guild.members.fetch(loan.playerId);
  const destinationRole = await guild.roles.fetch(loan.destinationTeamRoleId);
  const originRole = await guild.roles.fetch(loan.originTeamRoleId);
  if (!destinationRole || !originRole) {
    throw new Error('The origin or destination team role no longer exists.');
  }
  // The loan remains authoritative even if the destination role was removed
  // outside the protected commands. Re-add it before returning the player.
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

  await completeTeamLoan({
    guildId: loan.guildId,
    playerId: loan.playerId,
    loanId: loan._id,
    returnedAt: loan.returnedAt || new Date(),
  }).catch(error => console.error('Could not mark loan as returned in transfer history:', error));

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
  if (completingGameweeks.has(guild.id)) {
    throw new Error('A gameweek completion is already being processed for this server.');
  }
  completingGameweeks.add(guild.id);
  try {
  // Persist an in-progress marker so a restart resumes this same gameweek
  // rather than incrementing the counter twice.
  await GameweekState.findOneAndUpdate(
    { guildId: guild.id },
    { $setOnInsert: { currentGameweek: 0, loansEnabled: false, completionPending: false } },
    { new: true, upsert: true, setDefaultsOnInsert: true }
  );

  let state = await GameweekState.findOneAndUpdate(
    { guildId: guild.id, completionPending: { $ne: true } },
    { $inc: { currentGameweek: 1 }, $set: { updatedBy: actorId, completionPending: true } },
    { new: true }
  );
  if (!state) state = await GameweekState.findOne({ guildId: guild.id });
  if (!state) throw new Error('Could not load the persisted gameweek state.');

  const currentGameweek = state.currentGameweek;
  try {
    const dueLoans = await PlayerLoan.find({
      guildId: guild.id,
      status: 'active',
      $expr: { $lte: [{ $add: ['$startedGameweek', '$durationWeeks'] }, currentGameweek] },
    }).sort({ activatedAt: 1 });

    const progressedLoans = await PlayerLoan.find({ guildId: guild.id, status: 'active' }).sort({ activatedAt: 1 });
    const progressed = progressedLoans.map(loan => ({
      loan,
      previousWeeks: Math.max(0, loan.startedGameweek + loan.durationWeeks - (currentGameweek - 1)),
      remainingWeeks: Math.max(0, loan.startedGameweek + loan.durationWeeks - currentGameweek),
    }));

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
    return { currentGameweek, progressed, returned, failed };
  } finally {
    await GameweekState.updateOne(
      { guildId: guild.id, currentGameweek, completionPending: true },
      { $set: { completionPending: false } }
    );
  }
  } finally {
    completingGameweeks.delete(guild.id);
  }
}

module.exports = {
  LOAN_OFFER_LIFETIME_MS,
  areLoansEnabled,
  setLoansEnabled,
  disableLoans,
  loanButtons,
  buildLoanEmbed,
  activateLoan,
  handleLoanButton,
  cancelLoan,
  completeGameweek,
  expirePendingLoanOffers,
  recoverInterruptedLoanActivations,
};
