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
      ];

      if (result.returned.length) {
        lines.push('', ...result.returned.map(loan =>
          `• <@${loan.playerId}> returned to **${loan.originTeamName}** from **${loan.destinationTeamName}**.`
        ));
      } else {
        lines.push('No loans reached their return date this gameweek.');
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

      return interaction.editReply({
        content: lines.join('\n'),
        allowedMentions: { parse: [] },
      });
    } catch (error) {
      console.error('Gameweek completion failed:', error);
      return interaction.editReply({
        content: 'Could not complete the gameweek. Check the bot logs and try again.',
      });
    }
  },
};
