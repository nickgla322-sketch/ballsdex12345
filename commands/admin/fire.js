const { SlashCommandBuilder, EmbedBuilder, MessageFlags } = require('discord.js');
const { logModerationAction } = require('../../utils/moderationLogger');
const { recordRateEvent, getGlobalStaffCooldown, reserveGlobalStaffAction, releaseGlobalStaffAction } = require('../../utils/moderationRateLimiter');

const FULL_STAFF_MANAGEMENT_ROLE_IDS = ['1374495075819847680', '1561183666976202832', '1374495070157406219', '1374495064901812285', '1374495059470188636', '1374495054231638107'];
const VICE_PRESIDENT_ROLE_ID = '1374495059470188636';
const PRESIDENT_ROLE_ID = '1374495054231638107';
const MOD_OVERSEER_ROLE_ID = '1374495087509114901';
const MEDIA_OVERSEER_ROLE_ID = '1374495108224909455';
const MEDIA_RANK_ROLE_IDS = ['1374495118794555433', '1374495113396486234'];
const GOVERNANCE_FIRE_PERMISSIONS = {
  '1374495075819847680': ['1374495070157406219', '1374495064901812285', '1374495059470188636'], // League Coordinator: Executive Director, Board, VP
  '1374495070157406219': ['1374495064901812285', '1374495059470188636'], // Executive Director: Board, VP
  '1374495064901812285': ['1374495059470188636'], // Board of Directors: VP
};
const FIREABLE_STAFF_ROLES = [
  { name: 'Trial Moderator', roleId: '1374495103049269298' },
  { name: 'Moderator', roleId: '1374495097961578656' },
  { name: 'Senior Moderator', roleId: '1374495092521566260' },
  { name: 'Mod Overseer', roleId: '1374495087509114901' },
  { name: 'Trial Media', roleId: '1374495118794555433' },
  { name: 'Media', roleId: '1374495113396486234' },
  { name: 'Media Overseer', roleId: '1374495108224909455' },
  { name: 'Stats Committee', roleId: '1374495123647369279' },
  { name: 'League Coordinator', roleId: '1374495075819847680' },
  { name: 'Executive Director', roleId: '1374495070157406219' },
  { name: 'Board of Directors', roleId: '1374495064901812285' },
];
const MODERATION_RANK_ROLE_IDS = [
  '1374495103049269298',
  '1374495097961578656',
  '1374495092521566260',
];
const LOG_CHANNEL_ID = '1374495742151884810';

module.exports = {
  data: new SlashCommandBuilder()
    .setName('fire')
    .setDescription('Remove a member from a staff role.')
    .addUserOption(option => option.setName('member').setDescription('Member to remove from staff').setRequired(true))
    .addStringOption(option => option.setName('reason').setDescription('Reason for removing this member').setMinLength(1).setMaxLength(500).setRequired(true))
    .setDefaultMemberPermissions(null),

  async execute(interaction, client) {
    if (!interaction.guild) {
      return interaction.reply({ content: 'This command can only be used in the league server.', flags: MessageFlags.Ephemeral });
    }
    const moderator = await interaction.guild.members.fetch(interaction.user.id).catch(() => null);
    if (!moderator) {
      return interaction.reply({ content: 'You do not have permission to use this command.', flags: MessageFlags.Ephemeral });
    }
    const hasFullAccess = moderator.roles.cache.some(role => FULL_STAFF_MANAGEMENT_ROLE_IDS.includes(role.id));
    const isVicePresident = moderator.roles.cache.has(VICE_PRESIDENT_ROLE_ID);
    const isPresident = moderator.roles.cache.has(PRESIDENT_ROLE_ID);
    const hasModOverseerAccess = moderator.roles.cache.has(MOD_OVERSEER_ROLE_ID);
    const hasMediaOverseerAccess = moderator.roles.cache.has(MEDIA_OVERSEER_ROLE_ID);
    const hasGovernanceAccess = moderator.roles.cache.some(role =>
      Object.values(GOVERNANCE_FIRE_PERMISSIONS).some(allowed => allowed.includes(role.id))
    );
    if (!hasFullAccess && !isVicePresident && !hasModOverseerAccess && !hasMediaOverseerAccess && !hasGovernanceAccess) {
      return interaction.reply({ content: 'You do not have permission to use this command.', flags: MessageFlags.Ephemeral });
    }
    const globalCooldown = await getGlobalStaffCooldown(interaction.guild.id);
    if (globalCooldown.active) {
      const timestamp = Math.floor(globalCooldown.blockedUntil.getTime() / 1000);
      return interaction.reply({
        content: `The global hire/fire limit has been reached. Nobody can use /hire or /fire until <t:${timestamp}:F> (<t:${timestamp}:R>).`,
        flags: MessageFlags.Ephemeral,
      });
    }

    const targetUser = interaction.options.getUser('member', true);
    const reason = interaction.options.getString('reason', true).trim();
    if (!reason) return interaction.reply({ content: 'A reason is required.', flags: MessageFlags.Ephemeral });

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const target = await interaction.guild.members.fetch(targetUser.id).catch(() => null);
    if (!target) return interaction.editReply({ content: 'That member is not in this server.' });
    const rolesToRemove = FIREABLE_STAFF_ROLES.filter(item => {
      if (!target.roles.cache.has(item.roleId)) return false;
      const governanceAllowedRoles = GOVERNANCE_FIRE_PERMISSIONS[item.roleId];
      if (governanceAllowedRoles) {
        return isPresident || isVicePresident || moderator.roles.cache.some(role => governanceAllowedRoles.includes(role.id));
      }
      return isPresident || isVicePresident || hasFullAccess ||
        (hasModOverseerAccess && MODERATION_RANK_ROLE_IDS.includes(item.roleId)) ||
        (hasMediaOverseerAccess && MEDIA_RANK_ROLE_IDS.includes(item.roleId));
    });
    if (!rolesToRemove.length) {
      return interaction.editReply({ content: 'That member does not have any staff roles you are allowed to remove.' });
    }

    try {
      const reservation = await reserveGlobalStaffAction(interaction.guild.id);
      if (!reservation.allowed) {
        const cooldown = await getGlobalStaffCooldown(interaction.guild.id);
        const timestamp = cooldown.blockedUntil ? Math.floor(cooldown.blockedUntil.getTime() / 1000) : null;
        return interaction.editReply({
          content: timestamp
            ? `The global hire/fire limit has been reached. Nobody can use /hire or /fire until <t:${timestamp}:F> (<t:${timestamp}:R>).`
            : 'The global hire/fire limit has been reached. Nobody can use /hire or /fire right now.',
        });
      }
      try {
        await target.roles.remove(rolesToRemove.map(item => item.roleId), `Removed from staff by ${interaction.user.tag}: ${reason}`);
      } catch (error) {
        await releaseGlobalStaffAction(interaction.guild.id);
        throw error;
      }
    } catch (error) {
      console.error('Failed to remove staff roles:', error);
      return interaction.editReply({ content: 'Could not remove the staff roles. Check the bot role position and permissions.' });
    }

    await logModerationAction({
      guildId: interaction.guild.id,
      moderatorId: interaction.user.id,
      action: 'Staff Fire',
      targetId: target.id,
      reason,
      details: `Removed staff roles: ${rolesToRemove.map(item => `${item.name} (${item.roleId})`).join(', ')}`,
      channelId: interaction.channelId,
    });
    try {
      await recordRateEvent({
        guildId: interaction.guild.id,
        moderatorId: interaction.user.id,
        action: 'staff_management',
        type: 'fire',
        targetId: target.id,
      });
    } catch (error) {
      console.error('Failed to update staff action rate limit:', error);
    }

    const embed = new EmbedBuilder()
      .setColor(0xff0000)
      .setTitle('Staff Member Removed')
      .addFields(
        { name: 'Member', value: `<@${target.id}> (${target.user.tag})`, inline: true },
        { name: 'Removed By', value: `<@${interaction.user.id}>`, inline: true },
        { name: 'Roles Removed', value: rolesToRemove.map(item => `<@&${item.roleId}> (${item.name})`).join('\\n') },
        { name: 'Reason', value: reason },
      )
      .setTimestamp();
    try {
      const logChannel = await client.channels.fetch(LOG_CHANNEL_ID);
      if (logChannel?.isTextBased() && logChannel.send) {
        await logChannel.send({ embeds: [embed], allowedMentions: { parse: [] } });
      }
    } catch (error) {
      console.error('Failed to send staff fire log:', error);
    }
    return interaction.editReply({
      content: `Successfully removed ${rolesToRemove.map(item => item.name).join(', ')} from <@${target.id}>.`,
      allowedMentions: { parse: [] },
    });
  },
};
