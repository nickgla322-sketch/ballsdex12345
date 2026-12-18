const { SlashCommandBuilder, MessageFlags } = require('discord.js');

const HIGH_RANK_ROLE_ID = '1561183666976202832';

module.exports = {
  data: new SlashCommandBuilder()
    .setName('pickup')
    .setDescription('Manage the active pickup.')
    .setDefaultMemberPermissions(null)
    .addSubcommand(subcommand =>
      subcommand
        .setName('close')
        .setDescription('Close the current pickup and delete its private channel.')
    ),

  async execute(interaction) {
    if (!interaction.guild) {
      return interaction.reply({
        content: 'This command can only be used in a server.',
        flags: MessageFlags.Ephemeral,
      });
    }

    const member = await interaction.guild.members.fetch(interaction.user.id).catch(() => null);
    if (!member || !member.roles.cache.has(HIGH_RANK_ROLE_ID)) {
      return interaction.reply({
        content: 'Only the High Rank role can close a pickup.',
        flags: MessageFlags.Ephemeral,
      });
    }

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    try {
      const closed = await require('../../utils/pickupManager').closeCurrentPickup(interaction.client);
      if (!closed) {
        return interaction.editReply('There is no active pickup to close.');
      }

      return interaction.editReply('The current pickup has been closed. Its private channel was deleted and a fresh queue has been opened.');
    } catch (error) {
      console.error('Failed to close the current pickup:', error);
      return interaction.editReply('I could not close the current pickup. Please try again or check the bot logs.');
    }
  },
};
