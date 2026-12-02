const { PermissionsBitField } = require('discord.js');
const ExtendedSlowmode = require('../models/extendedSlowmode');
const ExtendedSlowmodeUser = require('../models/extendedSlowmodeUser');

function formatDuration(seconds) {
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (hours && minutes) return `${hours}h ${minutes}m`;
  if (hours) return `${hours} hour${hours === 1 ? '' : 's'}`;
  return `${minutes} minute${minutes === 1 ? '' : 's'}`;
}

module.exports = {
  name: 'messageCreate',

  async execute(message) {
    if (!message.guild || message.author.bot || !message.channel) return;

    try {
      const config = await ExtendedSlowmode.findOne({
        guildId: message.guild.id,
        channelId: message.channel.id,
      }).lean();

      if (!config) return;

      // Match Discord's normal moderation bypass behavior.
      const memberPermissions = message.member?.permissions;
      if (
        memberPermissions?.has(PermissionsBitField.Flags.ManageMessages) ||
        memberPermissions?.has(PermissionsBitField.Flags.ManageChannels)
      ) {
        return;
      }

      const now = new Date();
      const cutoff = new Date(now.getTime() - config.seconds * 1000);

      // Atomic conditional update: only one message per user can pass in the
      // configured window, including when two messages arrive simultaneously.
      let allowed = false;
      try {
        const updated = await ExtendedSlowmodeUser.findOneAndUpdate(
          {
            guildId: message.guild.id,
            channelId: message.channel.id,
            userId: message.author.id,
            $or: [
              { lastMessageAt: { $lte: cutoff } },
              { lastMessageAt: { $exists: false } },
            ],
          },
          { $set: { lastMessageAt: now } },
          { upsert: true, new: true, setDefaultsOnInsert: true },
        );
        allowed = Boolean(updated);
      } catch (error) {
        // A duplicate-key upsert means another message already claimed this
        // user's cooldown window.
        if (error.code !== 11000) throw error;
      }

      if (allowed) return;

      await message.delete().catch(error => {
        console.error('Could not delete message during extended slowmode:', error);
      });

      const previous = await ExtendedSlowmodeUser.findOne({
        guildId: message.guild.id,
        channelId: message.channel.id,
        userId: message.author.id,
      }).lean();

      const lastMessageAt = previous?.lastMessageAt
        ? new Date(previous.lastMessageAt).getTime()
        : now.getTime();
      const remainingSeconds = Math.max(
        1,
        Math.ceil((lastMessageAt + config.seconds * 1000 - Date.now()) / 1000),
      );

      await message.author.send(
        `Your message in **#${message.channel.name}** was removed because this channel has extended slowmode enabled. You can send another message in approximately **${formatDuration(remainingSeconds)}**.`,
      ).catch(() => {});
    } catch (error) {
      console.error('Extended slowmode enforcement error:', error);
    }
  },
};
