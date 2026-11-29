const { SlashCommandBuilder, MessageFlags } = require('discord.js');
const { completeGameweek } = require('../../utils/loanManager');

const GAMEWEEK_DONE_ROLE_IDS = [
  '1374495054231638107', // President
  '1374495059470188636', // Vice President
];

module.exports = {
  data: new SlashCommandBuilder()
    .setName('gameweekdone')
    .setDescription('Mark the current gameweek as complete and return due loaned players'),

  async execute(interaction) {
    if (!GAMEWEEK_DONE_ROLE_IDS.some(roleId => interaction.member.roles.cache.has(roleId))) {
      return interaction.reply({
        content: 'Only the President and Vice President can mark a gameweek as complete.',
        flags: MessageFlags.Ephemeral,
      });
    }

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    try {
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
        lines.push(
          '',
          `**Could not return ${result.failed.length} player(s):**`,
          ...result.failed.map(item => `• <@${item.loan.playerId}>: ${item.reason}`),
          '',
          'These loans remain active and will be retried the next time /gameweekdone is run.'
        );
      }

      const chunks = [];
      let currentChunk = '';
      for (const line of lines) {
        const next = currentChunk ? `${currentChunk}\\n${line}` : line;
        if (next.length > 1900 && currentChunk) {
          chunks.push(currentChunk);
          currentChunk = line;
        } else {
          currentChunk = next;
        }
      }
      if (currentChunk) chunks.push(currentChunk);

      await interaction.editReply({
        content: chunks.shift() || 'Gameweek completed.',
        allowedMentions: { parse: [] },
      });

      for (const chunk of chunks) {
        await interaction.followUp({
          content: chunk,
          allowedMentions: { parse: [] },
          flags: MessageFlags.Ephemeral,
        });
      }
    } catch (error) {
      console.error('Gameweek completion failed:', error);
      return interaction.editReply({
        content: 'Could not complete the gameweek. Check the bot logs and try again.',
      });
    }
  },
};
