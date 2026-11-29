
const {
  SlashCommandBuilder,
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ComponentType,
  MessageFlags,
} = require('discord.js');

const { SIGN_ROLE } = require('../../utils/permissions');
const { logAction } = require('../../utils/logger');
const { ROSTER_MAX, withRosterSlot } = require('../../utils/roster');

const Staffs = require('../../models/staffs');
const Teams = require('../../models/teams');
const { recordTeamSigning, recordTeamRelease } = require('../../utils/transferHistory');
const TransferHistory = require('../../models/transferHistory');
const PlayerLoan = require('../../models/playerLoan');

const POTENTIAL_LOAN_FRAUD_CHANNEL_ID = '1374495867691597976';

const FREE_AGENT_ROLE_ID = '1374495332846669956';


function getTeamLogoUrl(emoji) {
  if (!emoji) return null;

  const match = emoji.match(/<a?:\w+:(\d+)>/);

  if (!match) return null;

  const extension = emoji.startsWith('<a:') ? 'gif' : 'webp';

  return `https://cdn.discordapp.com/emojis/${match[1]}.${extension}?size=256&quality=lossless`;
}

module.exports = {
  data: new SlashCommandBuilder()
    .setName('sign')
    .setDescription('Sign a player to your team')
    .addUserOption(opt =>
      opt
        .setName('player')
        .setDescription('Player to sign')
        .setRequired(true)
    ),

  async execute(interaction, client) {
    const allowedRoles = (
      Array.isArray(SIGN_ROLE) ? SIGN_ROLE : [SIGN_ROLE]
    ).filter(Boolean);

    if (
      allowedRoles.length === 0 ||
      !allowedRoles.some(roleId =>
        interaction.member.roles.cache.has(roleId)
      )
    ) {
      return interaction.reply({
        content: 'You do not have permission to use this command.',
        flags: MessageFlags.Ephemeral,
      });
    }

    const staffEntry = await Staffs.findOne({
      userId: interaction.user.id,
    });

    if (!staffEntry) {
      return interaction.reply({
        content: 'You are not assigned to any team.',
        flags: MessageFlags.Ephemeral,
      });
    }

    const team = await Teams.findOne({
      roleId: staffEntry.teamRoleId,
    });

    if (!team) {
      return interaction.reply({
        content: 'Your team no longer exists.',
        flags: MessageFlags.Ephemeral,
      });
    }

    const player = interaction.options.getUser('player');

    if (player.id === interaction.user.id) {
      return interaction.reply({
        content: 'You cannot sign yourself.',
        flags: MessageFlags.Ephemeral,
      });
    }

    let member;

    try {
      member = await interaction.guild.members.fetch(player.id);
    } catch {
      return interaction.reply({
        content: 'This player could not be found in the server.',
        flags: MessageFlags.Ephemeral,
      });
    }

    const activeLoan = await PlayerLoan.findOne({
      guildId: interaction.guild.id,
      playerId: player.id,
      status: { $in: ['active', 'activating'] },
    }).lean();
    if (activeLoan) {
      return interaction.reply({
        content: `<@${player.id}> is currently loaned to **${activeLoan.destinationTeamName}**. You cannot sign a player who is under an active loan.`,
        allowedMentions: { parse: [] },
        flags: MessageFlags.Ephemeral,
      });
    }

    const allTeams = await Teams.find();

    const alreadyOnTeam = allTeams.find(t =>
      member.roles.cache.has(t.roleId)
    );

    if (alreadyOnTeam) {
      return interaction.reply({
        content: `<@${player.id}> is already on **${alreadyOnTeam.name}**.`,
        allowedMentions: { parse: [] },
        flags: MessageFlags.Ephemeral,
      });
    }

    // Enforce the shared roster cap across both /sign and /appoint.
    let rosterResult;

    try {
      rosterResult = await withRosterSlot(
        interaction.guild,
        team.roleId,
        async () => {
          const hadFreeAgentRole = member.roles.cache.has(FREE_AGENT_ROLE_ID);
          try {
            await member.roles.add(
              team.roleId,
              `Signed by ${interaction.user.tag}`
            );

            if (hadFreeAgentRole) {
              await member.roles.remove(
                FREE_AGENT_ROLE_ID,
                `Signed to ${team.name} by ${interaction.user.tag}`
              );
            }
          } catch (error) {
            console.error('Error updating player roles:', error);
            await member.roles.remove(
              team.roleId,
              'Rolling back incomplete signing'
            ).catch(() => {});
            if (hadFreeAgentRole) {
              await member.roles.add(
                FREE_AGENT_ROLE_ID,
                'Restoring Free Agent role after failed signing'
              ).catch(() => {});
            }
            throw error;
          }
        }
      );
    } catch (error) {
      console.error('Error processing signing:', error);

      return interaction.reply({
        content:
          'The player could not be signed correctly. Check the bot role permissions and role hierarchy.',
        flags: MessageFlags.Ephemeral,
      });
    }

    if (!rosterResult.ok) {
      return interaction.reply({
        content: rosterResult.full
          ? `Your team is full (**${rosterResult.count}/16**). You must release a player before signing anyone else.`
          : 'A roster change for your team is already being processed. Please try again in a moment.',
        flags: MessageFlags.Ephemeral,
      });
    }

    const rosterCount = rosterResult.count;

    // A prior club departure followed by a new signing is flagged for review.
    // This checks the latest completed club stint, regardless of the time gap.
    const previousClubStint = await TransferHistory.findOne({
      guildId: interaction.guild.id,
      playerId: player.id,
      eventType: 'team',
      endedAt: { $ne: null },
    }).sort({ endedAt: -1, startedAt: -1 }).lean();

    await recordTeamSigning({
      guildId: interaction.guild.id,
      playerId: player.id,
      team,
      signedBy: interaction.user.id,
    }).catch(error => console.error('Failed to record player signing:', error));

    if (previousClubStint && previousClubStint.teamRoleId !== team.roleId) {
      const fraudChannel = await client.channels.fetch(POTENTIAL_LOAN_FRAUD_CHANNEL_ID).catch(error => {
        console.error('Could not fetch potential loan fraud channel:', error);
        return null;
      });
      if (fraudChannel?.isTextBased()) {
        await fraudChannel.send({
          content:
            `⚠️ **POTENTIAL LOAN FRAUD**\n` +
            `<@${player.id}> was released/demanded from **${previousClubStint.teamName || 'their previous club'}** ` +
            `and has now been signed to **${team.name}**.`,
          allowedMentions: { users: [player.id] },
        }).catch(error => console.error('Failed to post potential loan fraud alert:', error));
      }
    }

    const guild = interaction.guild;
    const teamLogoUrl = getTeamLogoUrl(team.emoji);

    const logEmbed = new EmbedBuilder()
      .setColor('#00AEEF')
      .setAuthor({
        name: guild.name,
        iconURL: guild.iconURL({ size: 256 }) || undefined,
      })
      .setTitle('Player Signed')
      .addFields(
        {
          name: 'Division',
          value: team.division || 'Unknown',
          inline: false,
        },
        {
          name: 'Team',
          value: `${team.emoji || ''} <@&${team.roleId}>`,
          inline: false,
        },
        {
          name: 'Signed Player',
          value: `<@${player.id}>`,
          inline: false,
        },
        {
          name: 'Signed By',
          value: `<@${interaction.user.id}>`,
          inline: false,
        }
      )
      .setTimestamp();

    if (teamLogoUrl) {
      logEmbed.setThumbnail(teamLogoUrl);
    }

    await logAction(client, {
      embeds: [logEmbed],
      allowedMentions: { parse: [] },
    });

    await interaction.reply({
      content: `<@${player.id}> has been signed to **${team.name}**.\nRoster is now **${rosterCount}/${ROSTER_MAX}**.`,
      allowedMentions: { parse: [] },
    });

    const dmEmbed = new EmbedBuilder()
      .setColor('#00AEEF')
      .setAuthor({
        name: 'Team Notification',
        iconURL: guild.iconURL({ size: 256 }) || undefined,
      })
      .setTitle('You Have Been Signed!')
      .setDescription(
        `You have been signed to ${team.emoji || ''} **${team.name}** ` +
        `in the **${guild.name}** server.`
      )
      .setTimestamp();

    if (teamLogoUrl) {
      dmEmbed.setThumbnail(teamLogoUrl);
    }

    const forceBtn = new ButtonBuilder()
      .setCustomId(`force_sign_${team.roleId}_${Date.now()}`)
      .setLabel('I Was Forced to Sign for This Team')
      .setStyle(ButtonStyle.Danger);

    const row = new ActionRowBuilder().addComponents(forceBtn);

    let dmMessage;

    try {
      dmMessage = await player.send({
        embeds: [dmEmbed],
        components: [row],
      });
    } catch {
      // The player may have DMs disabled.
    }

    if (!dmMessage) return;

    const collector = dmMessage.createMessageComponentCollector({
      componentType: ComponentType.Button,
      time: 24 * 60 * 60 * 1000,
    });

    collector.on('collect', async btnInteraction => {
      if (btnInteraction.user.id !== player.id) {
        return btnInteraction.reply({
          content: 'This button is not for you.',
          flags: MessageFlags.Ephemeral,
        });
      }

      try {
        await btnInteraction.deferReply({
          flags: MessageFlags.Ephemeral,
        });

        const currentMember = await interaction.guild.members
          .fetch(player.id)
          .catch(() => null);

        if (!currentMember) {
          await btnInteraction.editReply({
            content:
              'You could not be found in the server. Please contact a server administrator.',
          });

          return;
        }

        // An active loan cannot be broken through the forced-signing button.
        const activeLoan = await PlayerLoan.findOne({
          guildId: interaction.guild.id,
          playerId: player.id,
          status: 'active',
        }).lean();
        if (activeLoan) {
          await currentMember.roles.add(team.roleId, 'Restoring destination team role for active loan').catch(() => {});
          await btnInteraction.editReply({
            content: `Your loan to **${activeLoan.destinationTeamName}** is still active. You cannot leave the loan through this button. Contact the President or Vice President about any loan issue.`,
          });
          return;
        }

        // Add Free Agent first; if removing the team role fails, restore
        // the member's original role state.
        const addedFreeAgent = !currentMember.roles.cache.has(FREE_AGENT_ROLE_ID);
        if (addedFreeAgent) {
          await currentMember.roles.add(
            FREE_AGENT_ROLE_ID,
            'Player reported a forced signing'
          );
        }

        try {
          if (currentMember.roles.cache.has(team.roleId)) {
            await currentMember.roles.remove(
              team.roleId,
              'Player reported a forced signing'
            );
          }
        } catch (roleError) {
          if (addedFreeAgent) {
            await currentMember.roles.remove(
              FREE_AGENT_ROLE_ID,
              'Rolling back incomplete forced-sign report'
            ).catch(() => {});
          }
          throw roleError;
        }

        await recordTeamRelease({
          guildId: interaction.guild.id,
          playerId: player.id,
          teamRoleId: team.roleId,
        }).catch(error => console.error('Failed to record forced-signing removal:', error));

        const forcedEmbed = new EmbedBuilder()
          .setColor('#e74c3c')
          .setAuthor({
            name: guild.name,
            iconURL: guild.iconURL({ size: 256 }) || undefined,
          })
          .setTitle('Forced Signing Reported')
          .addFields(
            {
              name: 'Division',
              value: team.division || 'Unknown',
              inline: false,
            },
            {
              name: 'Team',
              value: `${team.emoji || ''} <@&${team.roleId}>`,
              inline: false,
            },
            {
              name: 'Player Removed',
              value: `<@${player.id}>`,
              inline: false,
            },
            {
              name: 'Originally Signed By',
              value: `<@${interaction.user.id}>`,
              inline: false,
            },
            {
              name: 'Reason',
              value: 'Player reported a forced signing.',
              inline: false,
            }
          )
          .setTimestamp();

        if (teamLogoUrl) {
          forcedEmbed.setThumbnail(teamLogoUrl);
        }

        await logAction(client, {
          embeds: [forcedEmbed],
          allowedMentions: { parse: [] },
        });

        await btnInteraction.editReply({
          content:
            `Your signing to **${team.name}** has been revoked. ` +
            'You have been given the Free Agent role.',
        });

        const disabledRow = new ActionRowBuilder().addComponents(
          ButtonBuilder.from(forceBtn).setDisabled(true)
        );

        await dmMessage.edit({
          components: [disabledRow],
        });

        collector.stop('reported');
      } catch (error) {
        console.error('Error handling forced signing report:', error);

        if (btnInteraction.deferred || btnInteraction.replied) {
          await btnInteraction.editReply({
            content:
              'An error occurred while processing your report. Please contact a server administrator.',
          }).catch(() => {});
        } else {
          await btnInteraction.reply({
            content: 'An error occurred while processing your report.',
            flags: MessageFlags.Ephemeral,
          }).catch(() => {});
        }
      }
    });

    collector.on('end', async () => {
      const disabledRow = new ActionRowBuilder().addComponents(
        ButtonBuilder.from(forceBtn).setDisabled(true)
      );

      await dmMessage.edit({
        components: [disabledRow],
      }).catch(() => {});
    });
  },
};
