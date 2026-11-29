const {
  SlashCommandBuilder,
  ActionRowBuilder,
  StringSelectMenuBuilder,
  ButtonBuilder,
  ButtonStyle,
  ComponentType,
  MessageFlags,
} = require('discord.js');

const Staffs = require('../../models/staffs');
const Teams = require('../../models/teams');
const PlayerLoan = require('../../models/playerLoan');
const getGuildMembers = require('../../utils/getGuildMembers');
const { LOAN_OFFER_LIFETIME_MS } = require('../../utils/loanManager');
const LOANS_CHANNEL_ID = '1576704752396411091';

const CHAIRMAN_ROLE_ID = '1374495155310297099';
const ACTIVE_STATUSES = ['pending', 'activating', 'active'];

async function awaitComponent(message, userId, componentType) {
  return message.awaitMessageComponent({
    componentType,
    time: 120000,
    filter: component => component.user.id === userId,
  });
}

module.exports = {
  data: new SlashCommandBuilder()
    .setName('loan')
    .setDescription('Offer to loan one of your players to another team')
    .addIntegerOption(option =>
      option
        .setName('gameweeks')
        .setDescription('How many completed gameweeks the loan will last')
        .setRequired(true)
        .addChoices(
          { name: '1 gameweek', value: 1 },
          { name: '2 gameweeks', value: 2 },
          { name: '3 gameweeks', value: 3 },
          { name: '4 gameweeks', value: 4 },
        )
    ),

  async execute(interaction, client) {
    if (!interaction.member.roles.cache.has(CHAIRMAN_ROLE_ID)) {
      return interaction.reply({
        content: 'Only team chairmen can use /loan.',
        flags: MessageFlags.Ephemeral,
      });
    }

    const staffEntry = await Staffs.findOne({
      userId: interaction.user.id,
      position: 'chairman',
    });
    if (!staffEntry) {
      return interaction.reply({
        content: 'You must be recorded as a team chairman to loan players.',
        flags: MessageFlags.Ephemeral,
      });
    }

    const originTeam = await Teams.findOne({ roleId: staffEntry.teamRoleId });
    if (!originTeam) {
      return interaction.reply({
        content: 'Your team could not be found in the league database.',
        flags: MessageFlags.Ephemeral,
      });
    }

    const durationWeeks = interaction.options.getInteger('gameweeks', true);

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    try {
      await getGuildMembers(interaction.guild);
      const originRole = await interaction.guild.roles.fetch(originTeam.roleId);
      if (!originRole) throw new Error('Your team role could not be found.');

      const teamStaff = await Staffs.find({ teamRoleId: originTeam.roleId }).lean();
      const staffIds = new Set(teamStaff.map(entry => entry.userId));
      await PlayerLoan.updateMany(
        { guildId: interaction.guild.id, status: 'pending', expiresAt: { $lte: new Date() } },
        { $set: { status: 'expired' } }
      );
      const existingLoans = await PlayerLoan.find({
        guildId: interaction.guild.id,
        status: { $in: ACTIVE_STATUSES },
      }).select('playerId').lean();
      const loanedPlayerIds = new Set(existingLoans.map(loan => loan.playerId));

      const players = [...originRole.members.values()].filter(member =>
        !member.user.bot &&
        !staffIds.has(member.id) &&
        !loanedPlayerIds.has(member.id)
      );

      if (!players.length) {
        return interaction.editReply({
          content: 'Your team has no eligible players available to loan. Staff members and players already involved in a pending or active loan are excluded.',
        });
      }

      if (players.length > 25) {
        return interaction.editReply({
          content: 'There are too many eligible players to display in one menu.',
        });
      }

      const playerMenu = new StringSelectMenuBuilder()
        .setCustomId('loan_player_select')
        .setPlaceholder('Choose a player from your team')
        .addOptions(players.map(member => ({
          label: (member.displayName || member.user.username).slice(0, 100),
          description: `@${member.user.username}`.slice(0, 100),
          value: member.id,
        })));

      await interaction.editReply({
        content: `**Your team:** ${originTeam.emoji || ''} **${originTeam.name}**\nSelect the player you want to loan:`,
        components: [new ActionRowBuilder().addComponents(playerMenu)],
      });

      const response = await interaction.fetchReply();
      let playerSelection;
      try {
        playerSelection = await awaitComponent(response, interaction.user.id, ComponentType.StringSelect);
      } catch {
        return interaction.editReply({ content: 'No player selected. The loan was cancelled.', components: [] });
      }
      await playerSelection.deferUpdate();
      const playerId = playerSelection.values[0];
      const playerMember = await interaction.guild.members.fetch(playerId).catch(() => null);
      if (!playerMember || !playerMember.roles.cache.has(originTeam.roleId)) {
        return interaction.editReply({ content: 'That player is no longer on your team. Please run /loan again.', components: [] });
      }

      const teams = await Teams.find({ roleId: { $ne: originTeam.roleId } }).sort({ name: 1 }).lean();
      if (!teams.length) {
        return interaction.editReply({ content: 'There are no other teams available for a loan.', components: [] });
      }
      if (teams.length > 25) {
        return interaction.editReply({ content: 'There are too many destination teams to display in one menu.', components: [] });
      }

      const teamMenu = new StringSelectMenuBuilder()
        .setCustomId('loan_team_select')
        .setPlaceholder('Choose the team receiving the loan')
        .addOptions(teams.map(team => ({
          label: team.name.slice(0, 100),
          description: `Division: ${team.division || 'Unassigned'}`.slice(0, 100),
          value: team.roleId,
        })));

      await interaction.editReply({
        content: `Player selected: <@${playerId}>\nChoose the destination team:`,
        components: [new ActionRowBuilder().addComponents(teamMenu)],
        allowedMentions: { parse: [] },
      });

      let teamSelection;
      try {
        teamSelection = await awaitComponent(response, interaction.user.id, ComponentType.StringSelect);
      } catch {
        return interaction.editReply({ content: 'No destination team selected. The loan was cancelled.', components: [] });
      }
      await teamSelection.deferUpdate();

      const destinationTeam = await Teams.findOne({
        roleId: teamSelection.values[0],
      });
      if (!destinationTeam || destinationTeam.roleId === originTeam.roleId) {
        return interaction.editReply({ content: 'That destination team is no longer available. Please run /loan again.', components: [] });
      }

      const destinationChairman = await Staffs.findOne({
        teamRoleId: destinationTeam.roleId,
        position: 'chairman',
      });
      if (!destinationChairman) {
        return interaction.editReply({
          content: `**${destinationTeam.name}** does not currently have a chairman, so a loan cannot be sent to that team.`,
          components: [],
        });
      }

      const alreadyLoaned = await PlayerLoan.findOne({
        guildId: interaction.guild.id,
        playerId,
        status: { $in: ACTIVE_STATUSES },
      });
      if (alreadyLoaned) {
        return interaction.editReply({ content: 'That player already has a pending or active loan.', components: [] });
      }

      const confirmRow = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setCustomId('loan_confirm_yes')
          .setLabel('Confirm Loan')
          .setStyle(ButtonStyle.Success),
        new ButtonBuilder()
          .setCustomId('loan_confirm_no')
          .setLabel('Cancel')
          .setStyle(ButtonStyle.Secondary),
      );

      await interaction.editReply({
        content:
          `**Please confirm this loan.**\n\n` +
          `Player: <@${playerId}>\n` +
          `From: **${originTeam.name}**\n` +
          `To: **${destinationTeam.name}**\n` +
          `Duration: **${durationWeeks} gameweek(s)**\n\n` +
          `Are you sure you want to loan this player to **${destinationTeam.name}**? ` +
          `The player will be ineligible to play for **${originTeam.name}** for ${durationWeeks} completed gameweek(s), ` +
          `and will only be permitted to play for **${destinationTeam.name}** during that period. ` +
          'A gameweek is counted only when an authorized administrator runs /gameweekdone.\n\n' +
          '**This action cannot be undone manually.** The destination chairman and the player must both accept the offer before any team roles change.',
        components: [confirmRow],
        allowedMentions: { parse: [] },
      });

      let confirmation;
      try {
        confirmation = await awaitComponent(response, interaction.user.id, ComponentType.Button);
      } catch {
        return interaction.editReply({ content: 'The confirmation timed out. No loan was created.', components: [] });
      }

      if (confirmation.customId !== 'loan_confirm_yes') {
        await confirmation.update({ content: 'Loan cancelled. No changes were made.', components: [] });
        return;
      }
      await confirmation.deferUpdate();

      // Recheck membership and loan status immediately before creating the offer.
      const refreshedPlayer = await interaction.guild.members.fetch(playerId).catch(() => null);
      if (!refreshedPlayer || !refreshedPlayer.roles.cache.has(originTeam.roleId)) {
        return interaction.editReply({ content: 'The player is no longer on your team. No loan offer was sent.', components: [] });
      }
      const playerStaff = await Staffs.findOne({ userId: playerId });
      if (playerStaff) {
        return interaction.editReply({ content: 'That user has a team staff position and cannot be loaned as a player.', components: [] });
      }
      const currentDestinationChairman = await Staffs.findOne({ teamRoleId: destinationTeam.roleId, position: 'chairman' });
      if (!currentDestinationChairman) {
        return interaction.editReply({ content: 'The destination team no longer has a chairman. No loan offer was sent.', components: [] });
      }
      const duplicate = await PlayerLoan.findOne({
        guildId: interaction.guild.id,
        playerId,
        status: { $in: ACTIVE_STATUSES },
      });
      if (duplicate) {
        return interaction.editReply({ content: 'That player already has a pending or active loan.', components: [] });
      }

      const loan = await PlayerLoan.create({
        guildId: interaction.guild.id,
        playerId,
        playerName: refreshedPlayer.displayName || refreshedPlayer.user.username,
        originTeamRoleId: originTeam.roleId,
        originTeamName: originTeam.name,
        destinationTeamRoleId: destinationTeam.roleId,
        destinationTeamName: destinationTeam.name,
        initiatedBy: interaction.user.id,
        destinationChairmanId: currentDestinationChairman.userId,
        durationWeeks,
        expiresAt: new Date(Date.now() + LOAN_OFFER_LIFETIME_MS),
      });


      const expiresUnix = Math.floor(loan.expiresAt.getTime() / 1000);
      const loanChannel = await client.channels.fetch(LOANS_CHANNEL_ID);
      if (!loanChannel?.isTextBased() || !loanChannel.send) {
        loan.status = 'failed';
        await loan.save();
        return interaction.editReply({ content: 'The Loans channel could not be accessed. No loan offer was sent.', components: [] });
      }

      const offerContent =
        `## PLAYER LOAN OFFER\\n` +
        `Player: <@${playerId}>\\n` +
        `From: **${originTeam.name}**\\n` +
        `To: **${destinationTeam.name}**\\n` +
        `Duration: **${durationWeeks} completed gameweek(s)**\\n` +
        `Initiated by: <@${interaction.user.id}> (origin team chairman)\\n` +
        `Destination chairman: <@${currentDestinationChairman.userId}>\\n\\n` +
        `**How to respond:** The player and destination chairman must each react to this message. React with 👍 to accept or 👎 to deny. Only those two users' reactions count.\\n` +
        `**Expires:** <t:${expiresUnix}:F> (<t:${expiresUnix}:R>). The offer expires in **1 day**.\\n` +
        `The player remains with **${originTeam.name}** unless and until both parties accept.`;

      let offerMessage;
      try {
        offerMessage = await loanChannel.send({ content: offerContent, allowedMentions: { parse: [] } });
        await offerMessage.react('👍');
        await offerMessage.react('👎');
        loan.loansChannelMessageId = offerMessage.id;
        loan.loansChannelId = LOANS_CHANNEL_ID;
        await loan.save();

        const common = `Loan offer details:\\nPlayer: <@${playerId}>\\nFrom: **${originTeam.name}**\\nTo: **${destinationTeam.name}**\\nDuration: **${durationWeeks} completed gameweek(s)**\\nInitiated by: <@${interaction.user.id}>\\nExpires: <t:${expiresUnix}:F> (in 1 day).\\n\\nTo accept or deny, go to <#${LOANS_CHANNEL_ID}> and react to the offer with 👍 to accept or 👎 to deny.`;
        const originDm = `You created a loan offer for <@${playerId}> to move from **${originTeam.name}** to **${destinationTeam.name}** for ${durationWeeks} completed gameweek(s).\\n\\nThe player and destination chairman have both been sent a DM explaining how to accept or deny the offer. The official offer is posted in <#${LOANS_CHANNEL_ID}> and expires in 1 day. You do not need to accept your own offer; only the player and destination chairman must react.\\n\\nOffer details:\\nPlayer: <@${playerId}>\\nFrom: **${originTeam.name}**\\nTo: **${destinationTeam.name}**\\nDuration: **${durationWeeks} completed gameweek(s)**\\nInitiated by: <@${interaction.user.id}>\\nExpires: <t:${expiresUnix}:F> (in 1 day).`;
        const destinationDm = `Your team has received a player loan offer. As destination chairman, you must accept or deny it.\\n\\n${common}`;
        const playerDm = `You have been placed in a player loan offer deal. This is only a proposal; your team will not change unless both you and the destination chairman accept.\\n\\n${common}`;

        const originUser = await client.users.fetch(interaction.user.id);
        const playerUser = await client.users.fetch(playerId);
        const destinationUser = await client.users.fetch(currentDestinationChairman.userId);
        await Promise.all([
          originUser.send({ content: originDm, allowedMentions: { parse: [] } }),
          playerUser.send({ content: playerDm, allowedMentions: { parse: [] } }),
          destinationUser.send({ content: destinationDm, allowedMentions: { parse: [] } }),
        ]);
      } catch (deliveryError) {
        loan.status = 'failed';
        await loan.save();
        if (offerMessage) {
          await offerMessage.edit({
            content: offerContent + '\\n\\n**CANCELLED:** The offer could not be delivered to everyone involved. No team roles were changed.',
            allowedMentions: { parse: [] },
          }).catch(() => {});
          await offerMessage.reactions.removeAll().catch(() => {});
        }
        console.error('Could not publish or notify all loan parties:', deliveryError);
        return interaction.editReply({
          content: 'The loan offer could not be posted or all three DMs could not be delivered. The offer was cancelled and no team roles were changed. Make sure everyone can receive DMs.',
          components: [],
        });
      }

      return interaction.editReply({
        content: `Loan offer posted in <#${LOANS_CHANNEL_ID}> for <@${playerId}>: **${originTeam.name} → ${destinationTeam.name}**, ${durationWeeks} gameweek(s).\\n\\nThe player and destination chairman were sent instructions by DM. Both must react in the Loans channel within **1 day**. The offer expires <t:${expiresUnix}:R>.`,
        components: [],
        allowedMentions: { parse: [] },
      });
    } catch (error) {
      console.error('Loan command failed:', error);
      return interaction.editReply({
        content: `Could not create the loan offer: ${error.message || 'unexpected error'}`,
        components: [],
      }).catch(() => {});
    }
  },
};
