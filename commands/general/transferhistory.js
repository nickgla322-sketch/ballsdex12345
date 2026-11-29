const {
  SlashCommandBuilder,
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ComponentType,
  MessageFlags,
} = require('discord.js');

const Teams = require('../../models/teams');
const TransferHistory = require('../../models/transferHistory');
const {
  backfillFromDiscordLogs,
  ensureCurrentTeamStint,
} = require('../../utils/transferHistory');

function durationLabel(start, end) {
  const milliseconds = Math.max(0, new Date(end || Date.now()) - new Date(start));
  const days = Math.floor(milliseconds / 86400000);
  const hours = Math.floor((milliseconds % 86400000) / 3600000);
  const minutes = Math.floor((milliseconds % 3600000) / 60000);
  if (days) return `${days}d ${hours}h`;
  if (hours) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
}

function makePage(records, page, pageCount, target, teamByRoleId) {
  const pageSize = 8;
  const slice = records.slice(page * pageSize, (page + 1) * pageSize);

  const fields = slice.map((record, index) => {
    const number = page * pageSize + index + 1;
    const started = Math.floor(new Date(record.startedAt).getTime() / 1000);
    const ended = record.endedAt
      ? Math.floor(new Date(record.endedAt).getTime() / 1000)
      : null;
    const duration = durationLabel(record.startedAt, record.endedAt);
    const signedBy = record.signedBy ? `<@${record.signedBy}>` : 'N/A';
    const baseline = record.source === 'baseline';
    const isLoan = record.eventType === 'loan';
    const team = teamByRoleId.get(record.teamRoleId);
    const emoji = team?.emoji ? `${team.emoji} ` : '';
    const teamName = record.teamName || team?.name || 'Unknown team';

    if (isLoan) {
      const origin = teamByRoleId.get(record.originTeamRoleId);
      const destination = teamByRoleId.get(record.destinationTeamRoleId);
      const originLabel = `${origin?.emoji ? `${origin.emoji} ` : ''}${record.originTeamName || origin?.name || 'Unknown team'}`;
      const destinationLabel = `${destination?.emoji ? `${destination.emoji} ` : ''}${record.destinationTeamName || destination?.name || teamName}`;
      const loanLines = [
        `**Loan started:** <t:${started}:f>`,
        `**From:** ${originLabel}`,
        `**To:** ${destinationLabel}`,
        `**Loan length:** ${record.durationWeeks || 0} gameweek(s)`,
        `**Initiated by:** ${record.initiatedBy ? `<@${record.initiatedBy}>` : signedBy}`,
        ended ? `**Returned:** <t:${ended}:f>` : '**Status:** Currently on loan',
      ];
      if (ended) loanLines.push(`**Time on loan:** ${duration}`);
      return {
        name: `${number}. 🔁 LOAN: ${originLabel} → ${destinationLabel}`.slice(0, 256),
        value: loanLines.join('\n').slice(0, 1024),
        inline: false,
      };
    }

    const previousTeam = record.previousTeamRoleId
      ? teamByRoleId.get(record.previousTeamRoleId)
      : null;
    const previousTeamName = record.previousTeamName || previousTeam?.name;
    const lines = [
      `${baseline ? '**Tracking began:**' : '**Signed:**'} <t:${started}:f>`,
      ...(previousTeamName ? [`**Transfer:** ${previousTeam?.emoji ? `${previousTeam.emoji} ` : ''}${previousTeamName} → ${emoji}${teamName}`] : []),
      ended ? `**Left:** <t:${ended}:f>` : '**Status:** Currently on this team',
      `**${baseline ? 'Time tracked' : 'Time at team'}:** ${duration}`,
      `**Signed by:** ${signedBy}`,
    ];

    if (baseline) {
      lines.push('_Already on this team when tracking began; original signing date and signer are unavailable._');
    }

    return {
      name: `${number}. ${emoji}${teamName}`.slice(0, 256),
      value: lines.join('\n').slice(0, 1024),
      inline: false,
    };
  });

  const embed = new EmbedBuilder()
    .setColor(0x5865f2)
    .setTitle(`Transfer History • ${target.username}`)
    .setDescription('Team signings, departures, and loan records, oldest first.')
    .addFields(fields)
    .setFooter({ text: `Page ${page + 1}/${pageCount} • ${records.length} recorded history events` })
    .setTimestamp();

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId('transferhistory_prev')
      .setLabel('Previous')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(page <= 0),
    new ButtonBuilder()
      .setCustomId('transferhistory_next')
      .setLabel('Next')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(page >= pageCount - 1),
  );

  return { embed, row };
}

module.exports = {
  data: new SlashCommandBuilder()
    .setName('transferhistory')
    .setDescription('View a member’s team transfer history')
    .addUserOption(option =>
      option.setName('member').setDescription('Member whose team history you want to view').setRequired(true)
    ),

  async execute(interaction, client) {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    const target = interaction.options.getUser('member', true);
    try {
      await backfillFromDiscordLogs(interaction.guild, client);

      const teams = await Teams.find();
      const member = await interaction.guild.members.fetch(target.id).catch(() => null);
      if (member) {
        const currentTeam = teams.find(team => member.roles.cache.has(team.roleId));
        if (currentTeam) {
          await ensureCurrentTeamStint({
            guildId: interaction.guild.id,
            playerId: target.id,
            team: currentTeam,
          });
        }
      }

      const records = await TransferHistory.find({
        guildId: interaction.guild.id,
        playerId: target.id,
      }).sort({ startedAt: 1 }).lean();

      if (!records.length) {
        return interaction.editReply({
          content: `No team transfer history could be found for <@${target.id}>. The bot will begin recording any future signings and releases.`,
          allowedMentions: { parse: [] },
        });
      }

      const pageSize = 8;
      const pageCount = Math.ceil(records.length / pageSize);
      let page = 0;
      const teamByRoleId = new Map(teams.map(team => [team.roleId, team]));
      const initial = makePage(records, page, pageCount, target, teamByRoleId);
      const message = await interaction.editReply({
        embeds: [initial.embed],
        components: pageCount > 1 ? [initial.row] : [],
        allowedMentions: { parse: [] },
      });

      if (pageCount <= 1) return;

      const collector = message.createMessageComponentCollector({
        componentType: ComponentType.Button,
        time: 120000,
        filter: button => button.user.id === interaction.user.id,
      });

      collector.on('collect', async button => {
        await button.deferUpdate();
        if (button.customId === 'transferhistory_prev') page = Math.max(0, page - 1);
        if (button.customId === 'transferhistory_next') page = Math.min(pageCount - 1, page + 1);
        const updated = makePage(records, page, pageCount, target, teamByRoleId);
        await interaction.editReply({
          embeds: [updated.embed],
          components: [updated.row],
          allowedMentions: { parse: [] },
        });
      });

      collector.on('end', async () => {
        await interaction.editReply({ components: [] }).catch(() => {});
      });
    } catch (error) {
      console.error('Error loading transfer history:', error);
      await interaction.editReply({
        content: 'Could not load transfer history. Check the bot logs and make sure the bot can read its transaction-log channel.',
        embeds: [],
        components: [],
      }).catch(() => {});
    }
  },
};
