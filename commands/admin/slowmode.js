const { SlashCommandBuilder, MessageFlags, PermissionsBitField } = require('discord.js');
const { logModerationAction } = require('../../utils/moderationLogger');
const ExtendedSlowmode = require('../../models/extendedSlowmode');

const ALLOWED_ROLE_IDS = [
  '1374495097961578656',
  '1374495092521566260',
  '1374495087509114901',
  '1561183666976202832',
];

const NATIVE_MAX_SECONDS = 21600;
const MAX_SECONDS = 86400;

module.exports = {
  data: new SlashCommandBuilder()
    .setName('slowmode')
    .setDescription('Set the slowmode cooldown for the current channel.')
    .addIntegerOption(option =>
      option.setName('seconds')
        .setDescription('Slowmode cooldown in seconds (0 disables slowmode; max 24 hours).')
        .setMinValue(0)
        .setMaxValue(MAX_SECONDS)
        .setRequired(true))
    .setDefaultMemberPermissions(null),

  async execute(interaction) {
    if (!interaction.guild || !interaction.channel) {
      return interaction.reply({
        content: 'This command can only be used in a server channel.',
        flags: MessageFlags.Ephemeral,
      });
    }

    const member = await interaction.guild.members.fetch(interaction.user.id).catch(() => null);
    if (!member || !member.roles.cache.some(role => ALLOWED_ROLE_IDS.includes(role.id))) {
      return interaction.reply({
        content: 'You do not have permission to use this command.',
        flags: MessageFlags.Ephemeral,
      });
    }

    const channel = interaction.channel;
    const seconds = interaction.options.getInteger('seconds', true);

    if (typeof channel.setRateLimitPerUser !== 'function') {
      return interaction.reply({
        content: 'This channel does not support slowmode.',
        flags: MessageFlags.Ephemeral,
      });
    }

    const botMember = interaction.guild.members.me;
    const botPermissions = botMember && channel.permissionsFor(botMember);
    if (!botPermissions?.has(PermissionsBitField.Flags.ManageChannels)) {
      return interaction.reply({
        content: 'I need the Manage Channels permission in this channel to change its slowmode.',
        flags: MessageFlags.Ephemeral,
      });
    }

    if (seconds > NATIVE_MAX_SECONDS && !botPermissions.has(PermissionsBitField.Flags.ManageMessages)) {
      return interaction.reply({
        content: 'For slowmode longer than 6 hours, I also need the Manage Messages permission so I can remove messages sent before the cooldown ends.',
        flags: MessageFlags.Ephemeral,
      });
    }

    try {
      if (seconds > NATIVE_MAX_SECONDS) {
        // Discord's native limit is 6 hours. Longer durations are enforced by
        // the messageCreate handler and persisted in MongoDB across restarts.
        await channel.setRateLimitPerUser(0, `Extended slowmode configured by ${interaction.user.tag}`);
        await ExtendedSlowmode.findOneAndUpdate(
          { guildId: interaction.guild.id, channelId: channel.id },
          { $set: { seconds, updatedBy: interaction.user.id } },
          { upsert: true, new: true, setDefaultsOnInsert: true },
        );
      } else {
        await channel.setRateLimitPerUser(
          seconds,
          `Slowmode changed by ${interaction.user.tag}`,
        );
        await ExtendedSlowmode.deleteOne({
          guildId: interaction.guild.id,
          channelId: channel.id,
        });
      }

      await logModerationAction({
        guildId: interaction.guild.id,
        moderatorId: interaction.user.id,
        action: 'Slowmode',
        reason: seconds === 0 ? 'Disabled slowmode' : `Set slowmode to ${seconds} seconds`,
        details: `Channel: <#${channel.id}> • ${seconds} seconds`,
        channelId: channel.id,
      });

      const setting = seconds === 0
        ? 'Slowmode has been disabled.'
        : seconds > NATIVE_MAX_SECONDS
          ? `Extended slowmode is now **${seconds} seconds** (${(seconds / 3600).toFixed(2)} hours). I will enforce this cooldown even though Discord's native limit is 6 hours.`
          : `Slowmode is now **${seconds} seconds**.`;

      return interaction.reply({
        content: `Updated slowmode for this channel (<#${channel.id}>). ${setting}`,
        flags: MessageFlags.Ephemeral,
      });
    } catch (error) {
      console.error('Slowmode command error:', error);
      return interaction.reply({
        content: 'I could not update slowmode. Check my channel permissions and try again.',
        flags: MessageFlags.Ephemeral,
      });
    }
  },
};
