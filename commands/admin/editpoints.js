const { SlashCommandBuilder, EmbedBuilder, MessageFlags } = require('discord.js');
const Warnings = require('../../models/warnings');
const { logModerationAction } = require('../../utils/moderationLogger');
const { getCommandCooldown, recordCommandAction, COMMAND_COOLDOWN_MESSAGE } = require('../../utils/moderationRateLimiter');

const EDIT_ROLE_IDS = ['1374495054231638107', '1374495059470188636', '1374495087509114901', '1374495075819847680']; // President, Vice President, Mod Overseer, League Coordinator
const LOG_CHANNEL_ID = '1374495867691597976';

module.exports = {
  data: new SlashCommandBuilder()
    .setName('editpoints')
    .setDescription('Set a member’s warning point total.')
    .addUserOption(option =>
      option.setName('member')
        .setDescription('Member whose points you want to edit')
        .setRequired(true))
    .addIntegerOption(option =>
      option.setName('points')
        .setDescription('New total warning points')
        .setMinValue(0)
        .setMaxValue(100000)
        .setRequired(true))
    .addStringOption(option =>
      option.setName('reason')
        .setDescription('Reason for changing the points')
        .setMinLength(1)
        .setMaxLength(500)
        .setRequired(true)),

  async execute(interaction, client) {
    const member = await interaction.guild.members.fetch(interaction.user.id).catch(() => null);
    if (!member || !EDIT_ROLE_IDS.some(roleId => member.roles.cache.has(roleId))) {
      return interaction.reply({ content: 'You do not have permission to use this command.', flags: MessageFlags.Ephemeral });
    }

    if (await getCommandCooldown(interaction.guild.id, interaction.user.id, 'editpoints')) {
      return interaction.reply({ content: COMMAND_COOLDOWN_MESSAGE, flags: MessageFlags.Ephemeral });
    }

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const target = interaction.options.getUser('member', true);
    const newPoints = interaction.options.getInteger('points', true);
    const reason = interaction.options.getString('reason', true).trim();

    const record = await Warnings.findOneAndUpdate(
      { guildId: interaction.guild.id, userId: target.id },
      {
        $set: { points: newPoints },
        $setOnInsert: { guildId: interaction.guild.id, userId: target.id, warningCount: 0 },
      },
      { upsert: true, new: false, setDefaultsOnInsert: true },
    );
    const oldPoints = record?.points || 0;
    let cooldownStarted = false;
    try {
      const result = await recordCommandAction({
        guildId: interaction.guild.id,
        moderatorId: interaction.user.id,
        action: 'editpoints',
        targetId: target.id,
        distinctTargets: true,
      });
      cooldownStarted = result.cooldownStarted;
    } catch (error) {
      console.error('Failed to record editpoints cooldown:', error);
    }

    await logModerationAction({
      guildId: interaction.guild.id,
      moderatorId: interaction.user.id,
      action: 'Edit Warning Points',
      targetId: target.id,
      reason,
      details: `Changed warning points from ${oldPoints} to ${newPoints}`,
    });

    const embed = new EmbedBuilder()
      .setColor(0xff0000)
      .setTitle('Warning Points Edited')
      .addFields(
        { name: 'Member', value: `<@${target.id}>`, inline: true },
        { name: 'Previous Points', value: String(oldPoints), inline: true },
        { name: 'New Points', value: String(newPoints), inline: true },
        { name: 'Edited By', value: `<@${interaction.user.id}>`, inline: true },
        { name: 'Reason', value: reason },
      )
      .setTimestamp();

    try {
      const channel = await client.channels.fetch(LOG_CHANNEL_ID);
      if (channel?.isTextBased() && channel.send) {
        await channel.send({ embeds: [embed], allowedMentions: { parse: [] } });
      }
    } catch (error) {
      console.error('Failed to log warning point edit:', error);
    }

    return interaction.editReply(cooldownStarted ? COMMAND_COOLDOWN_MESSAGE : `Updated <@${target.id}> from **${oldPoints}** to **${newPoints}** warning points.`);
  },
};
