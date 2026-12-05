const {
  SlashCommandBuilder,
  ActionRowBuilder,
  StringSelectMenuBuilder,
  ButtonBuilder,
  ButtonStyle,
  ComponentType,
  MessageFlags,
  EmbedBuilder,
} = require('discord.js');

const Staffs = require('../../models/staffs');
const Teams = require('../../models/teams');
const Divisions = require('../../models/divisions');
const PlayerLoan = require('../../models/playerLoan');
const getGuildMembers = require('../../utils/getGuildMembers');
const { LOAN_OFFER_LIFETIME_MS, loanButtons, buildLoanEmbed, areLoansEnabled, cancelLoan } = require('../../utils/loanManager');
const LOANS_CHANNEL_ID = '1576704752396411091';
const {
  ASSISTANT_MANAGER_ROLE,
  MANAGER_ROLE,
  CHAIRMAN_ROLE,
} = require('../../utils/permissions');
const TEAM_STAFF_ROLE_IDS = [ASSISTANT_MANAGER_ROLE, MANAGER_ROLE, CHAIRMAN_ROLE].filter(Boolean);

function hasTeamManagementRole(member) {
  return TEAM_STAFF_ROLE_IDS.some(roleId => member.roles.cache.has(roleId));
}

const CHAIRMAN_ROLE_ID = '1374495155310297099';
const PRESIDENT_ROLE_ID = '1374495054231638107';
const VICE_PRESIDENT_ROLE_ID = '1374495059470188636';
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
    .setDescription('Manage player loans')
    .addSubcommand(subcommand =>
      subcommand
        .setName('offer')
        .setDescription('Offer to loan one of your players to another team')
        .addIntegerOption(option =>
          option
            .setName('gameweeks')
            .setDescription('How many gameweeks the loan will last')
            .setRequired(true)
            .addChoices(
              { name: '1 gameweek', value: 1 },
              { name: '2 gameweeks', value: 2 },
              { name: '3 gameweeks', value: 3 },
            )
        )
    )
    .addSubcommand(subcommand =>
      subcommand
        .setName('cancel')
        .setDescription('Cancel an active loan and return the player to their original team')
        .addUserOption(option =>
          option
            .setName('player')
            .setDescription('Player whose active loan should be cancelled')
            .setRequired(true)
        )
    ),

  async execute(interaction, client) {
    if (interaction.options.getSubcommand() === 'cancel') {
      const isLeagueAdmin = interaction.member.roles.cache.has(PRESIDENT_ROLE_ID) ||
        interaction.member.roles.cache.has(VICE_PRESIDENT_ROLE_ID);
      if (!isLeagueAdmin) {
        return interaction.reply({
          content: 'Only the President or Vice President can cancel an active loan. Bring loan disputes to them.',
          flags: MessageFlags.Ephemeral,
        });
      }

      const player = interaction.options.getUser('player', true);
      const loan = await PlayerLoan.findOne({
        guildId: interaction.guild.id,
        playerId: player.id,
        status: 'active',
      });
      if (!loan) {
        return interaction.reply({
          content: `<@${player.id}> does not have an active loan to cancel.`,
          allowedMentions: { parse: [] },
          flags: MessageFlags.Ephemeral,
        });
      }

      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      try {
        const rosterCount = await cancelLoan(loan, interaction.guild, interaction.user.id);
        const loanMessage = loan.loansChannelMessageId
          ? await client.channels.fetch(loan.loansChannelId || LOANS_CHANNEL_ID)
              .then(channel => channel.messages.fetch(loan.loansChannelMessageId))
              .catch(() => null)
          : null;
        if (loanMessage) {
          await loanMessage.edit({
            embeds: [await buildLoanEmbed(loan, client, {
              title: 'LOAN CANCELLED BY LEAGUE ADMINISTRATION',
              statusNote: `Cancelled by <@${interaction.user.id}>. <@${player.id}> has been returned to **${loan.originTeamName}**.`,
            })],
            components: [],
            allowedMentions: { parse: [] },
          }).catch(error => console.error('Could not update cancelled loan post:', error));
        }
        const playerUser = await client.users.fetch(player.id).catch(() => null);
        if (playerUser) {
          await playerUser.send(`Your loan to **${loan.destinationTeamName}** was cancelled by league administration. You have been returned to **${loan.originTeamName}**.`).catch(() => {});
        }
        return interaction.editReply({
          content: `Cancelled <@${player.id}>'s loan to **${loan.destinationTeamName}**. They have been returned to **${loan.originTeamName}**. The loan record remains visible as cancelled. Original team roster: **${rosterCount}/16**.`,
          allowedMentions: { parse: [] },
        });
      } catch (error) {
        console.error('Failed to cancel loan:', error);
        return interaction.editReply({ content: `Could not cancel this loan: ${error.message}` });
      }
    }

    if (!interaction.member.roles.cache.has(CHAIRMAN_ROLE_ID)) {
      return interaction.reply({
        content: 'Only team chairmen can use /loan.',
        flags: MessageFlags.Ephemeral,
      });
    }

    if (!(await areLoansEnabled(interaction.guild.id))) {
      return interaction.reply({
        content: 'Wait until loans are permitted, which is when all teams have played their matches for this gameweek.',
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
    if (!Number.isInteger(durationWeeks) || durationWeeks < 1 || durationWeeks > 3) {
      return interaction.reply({
        content: 'Loan duration must be between 1 and 3 gameweeks.',
        flags: MessageFlags.Ephemeral,
      });
    }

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
        !hasTeamManagementRole(member) &&
        !loanedPlayerIds.has(member.id)
      );

      if (!players.length) {
        return interaction.editReply({
          content: 'Your team has no eligible players available to loan. Assistant managers, managers, chairmen, other team staff, and players already involved in a pending or active loan are excluded. A player must be demoted before they can be loaned.',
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

      // Choose the destination league first, then show only teams in that league.
      const divisions = await Divisions.find().sort({ name: 1 }).lean();
      if (!divisions.length) return interaction.editReply({ content: 'There are no leagues available for a destination loan.', components: [] });
      if (divisions.length > 25) return interaction.editReply({ content: 'There are too many leagues to display in one menu.', components: [] });

      const leagueMenu = new StringSelectMenuBuilder()
        .setCustomId('loan_league_select')
        .setPlaceholder('Choose the destination league')
        .addOptions(divisions.map(division => {
          const option = { label: division.name.slice(0, 100), value: division.name };
          if (division.emoji) option.emoji = division.emoji;
          return option;
        }));

      await interaction.editReply({
        content: `Player selected: <@${playerId}>\nChoose the destination league:`,
        components: [new ActionRowBuilder().addComponents(leagueMenu)],
        allowedMentions: { parse: [] },
      });

      let leagueSelection;
      try { leagueSelection = await awaitComponent(response, interaction.user.id, ComponentType.StringSelect); }
      catch { return interaction.editReply({ content: 'No destination league selected. The loan was cancelled.', components: [] }); }
      await leagueSelection.deferUpdate();

      const selectedLeagueName = leagueSelection.values[0];
      const selectedLeague = await Divisions.findOne({ name: selectedLeagueName }).lean();
      if (!selectedLeague) return interaction.editReply({ content: 'That league is no longer available. Please run /loan again.', components: [] });

      const teams = await Teams.find({ division: selectedLeague.name, roleId: { $ne: originTeam.roleId } }).sort({ name: 1 }).lean();
      if (!teams.length) return interaction.editReply({ content: `There are no other teams in ${selectedLeague.emoji || ''} **${selectedLeague.name}** available for a loan.`, components: [] });
      if (teams.length > 25) return interaction.editReply({ content: `There are too many teams in ${selectedLeague.name} to display in one menu.`, components: [] });

      const teamMenu = new StringSelectMenuBuilder()
        .setCustomId('loan_team_select')
        .setPlaceholder(`Choose a team in ${selectedLeague.name}`)
        .addOptions(teams.map(team => {
          const option = {
            label: team.name.slice(0, 100),
            description: `${selectedLeague.emoji || ''} ${selectedLeague.name}`.slice(0, 100),
            value: team.roleId,
          };
          if (team.emoji) option.emoji = team.emoji;
          return option;
        }));

      await interaction.editReply({
        content: `Player selected: <@${playerId}>\nDestination league: ${selectedLeague.emoji || ''} **${selectedLeague.name}**\nChoose the destination team:`,
        components: [new ActionRowBuilder().addComponents(teamMenu)],
        allowedMentions: { parse: [] },
      });

      let teamSelection;
      try { teamSelection = await awaitComponent(response, interaction.user.id, ComponentType.StringSelect); }
      catch { return interaction.editReply({ content: 'No destination team selected. The loan was cancelled.', components: [] }); }
      await teamSelection.deferUpdate();

      const destinationTeam = await Teams.findOne({ roleId: teamSelection.values[0], division: selectedLeague.name });
      if (!destinationTeam || destinationTeam.roleId === originTeam.roleId) {
        return interaction.editReply({ content: 'That destination team is no longer available in the selected league. Please run /loan again.', components: [] });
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
          `Are you sure you want to loan this player to **${destinationTeam.emoji || ''} ${destinationTeam.name}**? ` +
          `The player will be ineligible to play for your club for ${durationWeeks} gameweek${durationWeeks === 1 ? '' : 's'}, ` +
          `and will only be allowed to play for **${destinationTeam.emoji || ''} ${destinationTeam.name}** during that period. ` +
          'A gameweek is every week of games. There are usually around 2-3 games a week.\n\n' +          '**This action cannot be undone manually.** The destination chairman and the player must both accept the offer before any team roles change.',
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
      if (playerStaff || hasTeamManagementRole(refreshedPlayer)) {
        const position = playerStaff?.position === 'assistant'
          ? 'Assistant Manager'
          : playerStaff?.position
            ? playerStaff.position.charAt(0).toUpperCase() + playerStaff.position.slice(1)
            : 'team management';
        return interaction.editReply({
          content: `That player is still an **${position}**. Assistant managers, managers, and chairmen cannot be loaned. They must be demoted and have their team staff role removed before a loan offer can be created.`,
          components: [],
        });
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

      if (!(await areLoansEnabled(interaction.guild.id))) {
        return interaction.editReply({ content: 'Wait until loans are permitted, which is when all teams have played their matches for this gameweek.', components: [] });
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

      const offerEmbed = await buildLoanEmbed(loan, client, {
        title: 'PLAYER LOAN OFFER',
        description: 'A player loan has been proposed. The player and destination chairman must both approve before the player changes teams. Only people involved in this loan offer can respond.',
      });

      let offerMessage;
      try {
        offerMessage = await loanChannel.send({ embeds: [offerEmbed], components: [loanButtons(loan._id.toString())], allowedMentions: { parse: [] } });
        loan.loansChannelMessageId = offerMessage.id;
        loan.loansChannelId = LOANS_CHANNEL_ID;
        await loan.save();

        // Post a separate, explicit ping beneath the embed so all three people
        // involved are notified in the Loans channel without changing the embed.
        const loanPartyIds = [...new Set([
          playerId,
          currentDestinationChairman.userId,
          interaction.user.id,
        ])];
        try {
          await loanChannel.send({
            content:
              `**Loan offer awaiting responses**\n` +
              `Player: <@${playerId}>\n` +
              `Destination chairman: <@${currentDestinationChairman.userId}>\n` +
              `Chairman who created the offer: <@${interaction.user.id}>\n\n` +
              'Please check the loan offer embed above.',
            allowedMentions: { users: loanPartyIds },
          });
        } catch (pingError) {
          // A ping failure must not cancel an otherwise successfully published offer.
          console.error('Could not send loan party ping in the Loans channel:', pingError);
        }

        const commonEmbed = await buildLoanEmbed(loan, client, {
          title: 'PLAYER LOAN OFFER',
          description: 'Review the details below, then respond using the buttons on the official offer in the Loans channel.',
        });
        const originEmbed = EmbedBuilder.from(commonEmbed).setDescription('You created this offer. The player and destination chairman must both accept; you do not need to respond.');
        const destinationEmbed = EmbedBuilder.from(commonEmbed).setDescription(`Your team has received this loan offer. As destination chairman, you must accept or decline it in <#${LOANS_CHANNEL_ID}>.`);
        const playerEmbed = EmbedBuilder.from(commonEmbed).setDescription(`You are the player named in this proposed loan. Your team will not change unless both you and the destination chairman accept in <#${LOANS_CHANNEL_ID}>.`);

        const originUser = await client.users.fetch(interaction.user.id);
        const playerUser = await client.users.fetch(playerId);
        const destinationUser = await client.users.fetch(currentDestinationChairman.userId);
        await Promise.all([
          originUser.send({ embeds: [originEmbed], allowedMentions: { parse: [] } }),
          playerUser.send({ embeds: [playerEmbed], allowedMentions: { parse: [] } }),
          destinationUser.send({ embeds: [destinationEmbed], allowedMentions: { parse: [] } }),
        ]);
      } catch (deliveryError) {
        loan.status = 'failed';
        await loan.save();
        if (offerMessage) {
          await offerMessage.edit({
            embeds: [await buildLoanEmbed(loan, client, { title: 'LOAN OFFER CANCELLED', statusNote: 'The offer could not be delivered to everyone involved. No team roles were changed.' })],
            allowedMentions: { parse: [] },
          }).catch(() => {});
          await offerMessage.edit({ components: [] }).catch(() => {});
        }
        console.error('Could not publish or notify all people involved in the loan:', deliveryError);
        return interaction.editReply({
          content: 'The loan offer could not be posted or all required DMs could not be delivered. The offer was cancelled and no team roles were changed. Make sure everyone can receive DMs.',
          components: [],
        });
      }

      return interaction.editReply({
        content: `Loan offer posted in <#${LOANS_CHANNEL_ID}>. The player and destination chairman were sent an embed with instructions. Both must respond within 24 hours.`,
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
