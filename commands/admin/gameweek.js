const { SlashCommandBuilder, MessageFlags } = require('discord.js');
const { completeGameweek, areLoansEnabled, setLoansEnabled, disableLoans } = require('../../utils/loanManager');

const GAMEWEEK_ADMIN_ROLE_IDS = [
  '1374495054231638107', // President
  '1374495059470188636', // Vice President
];

function splitMessages(lines) {
  const chunks = [];
  let current = '';
  for (const line of lines) {
    const next = current ? `${current}\n${line}` : line;
    if (next.length > 1900 && current) {
      chunks.push(current);
      current = line;
    } else {
      current = next;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

module.exports = {
  data: new SlashCommandBuilder()
    .setName('gameweek')
    .setDescription('Manage gameweek progress and the loan window')
    .addSubcommandGroup(group =>
      group
        .setName('loans')
        .setDescription('Enable or disable player loans')
        .addSubcommand(subcommand =>
          subcommand.setName('enable').setDescription('Allow new loan offers and approvals')
        )
        .addSubcommand(subcommand =>
          subcommand.setName('disable').setDescription('Close the loan deadline and end all loans')
        )
    )
    .addSubcommand(subcommand =>
      subcommand.setName('complete').setDescription('Mark the current gameweek as complete')
    ),

  async execute(interaction, client) {
    if (!GAMEWEEK_ADMIN_ROLE_IDS.some(roleId => interaction.member.roles.cache.has(roleId))) {
      return interaction.reply({
        content: 'Only the President and Vice President can manage the gameweek.',
        flags: MessageFlags.Ephemeral,
      });
    }

    const group = interaction.options.getSubcommandGroup(false);
    const subcommand = interaction.options.getSubcommand();

    if (group === 'loans' && subcommand === 'enable') {
      const state = await setLoansEnabled(interaction.guild.id, true, interaction.user.id);
      return interaction.reply({
        content: `Loans are now **ENABLED** for gameweek ${state.currentGameweek + 1}. Chairmen can use /loan, and both required approvals can be submitted.`,
        flags: MessageFlags.Ephemeral,
      });
    }

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    try {
      if (group === 'loans' && subcommand === 'disable') {
        const result = await disableLoans(client, interaction.guild, interaction.user.id);
        const lines = [
          '**LOAN DEADLINE HIT - LOANS DISABLED**',
          `Pending offers closed: **${result.expired.length}**`,
          `Active loans ended and players returned: **${result.ended.length}**`,
        ];
        if (result.expired.length) {
          lines.push('', '**Expired pending offers:**', ...result.expired.map(loan => `• <@${loan.playerId}>: ${loan.originTeamName} → ${loan.destinationTeamName}`));
        }
        if (result.ended.length) {
          lines.push('', '**Loans ended:**', ...result.ended.map(loan => `• <@${loan.playerId}> returned to **${loan.originTeamName}** from **${loan.destinationTeamName}**`));
        }
        if (result.failed.length) {
          lines.push('', `**Could not end ${result.failed.length} active loan(s):**`, ...result.failed.map(item => `• <@${item.loan.playerId}>: ${item.reason}`));
        }
        const chunks = splitMessages(lines);
        await interaction.editReply({ content: chunks.shift() || 'Loans disabled.', allowedMentions: { parse: [] } });
        for (const chunk of chunks) {
          await interaction.followUp({ content: chunk, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
        }
        return;
      }

      if (subcommand === 'complete') {
        const result = await completeGameweek(interaction.guild, interaction.user.id);
        const lines = [
          `**Gameweek ${result.currentGameweek} marked as complete.**`,
          `Players returned to their original teams: **${result.returned.length}**`,
          '',
          '**Loan progress this gameweek:**',
        ];
        if (result.progressed.length) {
          lines.push(...result.progressed.map(({ loan, previousWeeks, remainingWeeks }) =>
            remainingWeeks === 0
              ? `• <@${loan.playerId}> ${previousWeeks} → 0 gameweeks left (returning to ${loan.originTeamName})`
              : `• <@${loan.playerId}> ${previousWeeks} → ${remainingWeeks} gameweek${remainingWeeks === 1 ? '' : 's'} left`
          ));
        } else {
          lines.push('No active loans progressed this gameweek.');
        }
        if (result.returned.length) {
          lines.push('', '**Loans completed and players returned:**', ...result.returned.map(loan =>
            `• <@${loan.playerId}> returned to **${loan.originTeamName}** from **${loan.destinationTeamName}**.`
          ));
        }
        if (result.failed.length) {
          lines.push('', `**Could not return ${result.failed.length} player(s):**`, ...result.failed.map(item =>
            `• <@${item.loan.playerId}>: ${item.reason}`
          ), '', 'These loans remain active and can be retried after the roster issue is fixed.');
        }
        const chunks = splitMessages(lines);
        await interaction.editReply({ content: chunks.shift() || 'Gameweek completed.', allowedMentions: { parse: [] } });
        for (const chunk of chunks) {
          await interaction.followUp({ content: chunk, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
        }
      }
    } catch (error) {
      console.error('Gameweek command failed:', error);
      await interaction.editReply({ content: 'Could not complete that gameweek action. Check the bot logs and try again.' });
    }
  },
};
