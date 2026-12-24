
module.exports = {
  name: 'interactionCreate',

  async execute(interaction, client) {
    if (
      !interaction.isChatInputCommand() &&
      !interaction.isStringSelectMenu() &&
      !interaction.isButton()
    ) {
      return;
    }

    // Restrict slash commands to the official GFC server.
    if (interaction.isChatInputCommand() && interaction.guildId !== '1276972644440346674') {
      await interaction.reply({
        content: 'GFC Bot commands are only usable in the official GFC server.',
        flags: require('discord.js').MessageFlags.Ephemeral,
      }).catch(() => {});
      return;
    }


    // Automatic pickup position selection
    if (interaction.isStringSelectMenu() && interaction.customId === 'pickup_position_select') {
      try {
        await require('../utils/pickupManager').handleSelect(interaction);
      } catch (error) {
        console.error('Error handling pickup position selection:', error);
        const reply = {
          content: 'Could not save your pickup position. Please try again.',
          flags: require('discord.js').MessageFlags.Ephemeral,
        };
        if (interaction.deferred || interaction.replied) await interaction.followUp(reply).catch(() => {});
        else await interaction.reply(reply).catch(() => {});
      }
      return;
    }

    // Automatic pickup queue and hosting buttons
    if (
      interaction.isButton() &&
      (interaction.customId === 'pickup_queue_join' ||
        interaction.customId === 'pickup_queue_leave' ||
        interaction.customId.startsWith('pickup_highrank_host:'))
    ) {
      try {
        await require('../utils/pickupManager').handleButton(interaction);
      } catch (error) {
        console.error('Error handling automatic pickup button:', error);
        const reply = {
          content: 'Could not process that pickup action.',
          flags: require('discord.js').MessageFlags.Ephemeral,
        };
        if (interaction.deferred || interaction.replied) await interaction.followUp(reply).catch(() => {});
        else await interaction.reply(reply).catch(() => {});
      }
      return;
    }

    if (interaction.isButton() && (interaction.customId.startsWith('loan_accept:') || interaction.customId.startsWith('loan_decline:'))) {
      const { handleLoanButton } = require('../utils/loanManager');
      try {
        await handleLoanButton(interaction, client);
      } catch (error) {
        console.error('Error handling player loan approval:', error);
        const reply = { content: 'Could not process this loan response.', flags: require('discord.js').MessageFlags.Ephemeral };
        if (interaction.deferred || interaction.replied) await interaction.followUp(reply).catch(() => {});
        else await interaction.reply(reply).catch(() => {});
      }
      return;
    }

    if (interaction.isButton() && interaction.customId.startsWith('futbot_pack_buy:')) {
      const command = client.commands.get('ssp');
      if (!command?.handleButton) return;
      try {
        await command.handleButton(interaction);
      } catch (error) {
        console.error('Error opening FutBot player pack:', error);
        const reply = { content: 'Could not open that player pack.' };
        if (interaction.deferred || interaction.replied) await interaction.followUp(reply).catch(() => {});
        else await interaction.reply(reply).catch(() => {});
      }
      return;
    }

    // FutBot reward-card quicksell buttons
    if (interaction.isButton() && interaction.customId.startsWith('futbot_quicksell:')) {
      const { handleQuickSell } = require('../utils/futbotDiscord');
      try {
        await handleQuickSell(interaction);
      } catch (error) {
        console.error('Error quickselling FutBot card:', error);
        const reply = { content: 'Could not quicksell that player card.' };
        if (interaction.deferred || interaction.replied) await interaction.followUp(reply).catch(() => {});
        else await interaction.reply(reply).catch(() => {});
      }
      return;
    }

    // FutBot player buy and sell buttons
    if (interaction.isButton() && interaction.customId.startsWith('futbot_buy:')) {
      const { handlePlayerBuy } = require('../utils/futbotDiscord');
      try {
        await handlePlayerBuy(interaction);
      } catch (error) {
        console.error('Error buying FutBot player:', error);
        const reply = { content: 'Could not buy that player.' };
        if (interaction.deferred || interaction.replied) await interaction.followUp(reply).catch(() => {});
        else await interaction.reply(reply).catch(() => {});
      }
      return;
    }

    if (interaction.isButton() && interaction.customId.startsWith('futbot_sell:')) {
      const { handlePlayerSell } = require('../utils/futbotDiscord');
      try {
        await handlePlayerSell(interaction);
      } catch (error) {
        console.error('Error selling FutBot player:', error);
        const reply = { content: 'Could not sell that player.' };
        if (interaction.deferred || interaction.replied) await interaction.followUp(reply).catch(() => {});
        else await interaction.reply(reply).catch(() => {});
      }
      return;
    }

    if (interaction.isButton() && interaction.customId.startsWith('futbot_sell_cancel:')) {
      const { handlePlayerSellCancel } = require('../utils/futbotDiscord');
      try {
        await handlePlayerSellCancel(interaction);
      } catch (error) {
        console.error('Error cancelling FutBot sale:', error);
        const reply = { content: 'Could not cancel that sale.' };
        if (interaction.deferred || interaction.replied) await interaction.followUp(reply).catch(() => {});
        else await interaction.reply(reply).catch(() => {});
      }
      return;
    }

    // FutBot daily reward card selection
    if (interaction.isButton() && interaction.customId.startsWith('futbot_daily_collect:')) {
      const { handleDailyCollect } = require('../utils/futbotDiscord');
      try {
        await handleDailyCollect(interaction);
      } catch (error) {
        console.error('Error collecting daily FutBot card:', error);
        const reply = { content: 'Could not collect that daily card.' };
        if (interaction.deferred || interaction.replied) await interaction.followUp(reply).catch(() => {});
        else await interaction.reply(reply).catch(() => {});
      }
      return;
    }

    // Slash command handler
    if (interaction.isChatInputCommand()) {
      // Acknowledge teaminfo before audit logging or other network requests.
      // Discord requires the initial response within 3 seconds.
      if (interaction.commandName === 'teaminfo') {
        try {
          await interaction.deferReply({
            flags: require('discord.js').MessageFlags.Ephemeral,
          });
        } catch (error) {
          console.error('Failed to acknowledge teaminfo interaction:', error);
          return;
        }
      }

      const commandLogChannelId = '1374495867691597976';
      const subcommand = interaction.commandName === 'mod'
        ? interaction.options.getSubcommand(false)
        : null;
      {
        const commandLog = {
          embeds: [{
            color: 0x5865f2,
            title: 'Command Used',
            fields: [
              { name: 'Command', value: `/${interaction.commandName}${subcommand ? ` ${subcommand}` : ''}`, inline: true },
              { name: 'Used By', value: `<@${interaction.user.id}> (${interaction.user.tag})`, inline: true },
              { name: 'Channel', value: interaction.channelId ? `<#${interaction.channelId}>` : 'Unknown', inline: true },
            ],
            timestamp: new Date().toISOString(),
          }],
          allowedMentions: { parse: [] },
        };
        try {
          const logChannel = await client.channels.fetch(commandLogChannelId);
          if (logChannel?.isTextBased() && logChannel.send) {
            await logChannel.send(commandLog);
          } else {
            console.error('Command audit log channel is unavailable.');
          }
        } catch (error) {
          console.error('Failed to send command audit log:', error);
        }
      }
      const command = client.commands.get(interaction.commandName);

      if (!command) return;

      try {
        const futbotCommands = new Set([
          'ssp',
        ]);

        if (futbotCommands.has(interaction.commandName)) {
          const futbotApi = require('../utils/futbotApi');
          await futbotApi.request('/api/v1/players/' + interaction.user.id, {
            method: 'POST',
            body: JSON.stringify({ name: interaction.user.username }),
          });
        }

        await command.execute(interaction, client);
      } catch (error) {
        console.error(
          `Error executing command ${interaction.commandName}:`,
          error
        );

        const reply = {
          content: 'An error occurred while executing this command.',
          flags: interaction.commandName === 'ssp' && interaction.options.getSubcommand(false) === 'help' ? require('discord.js').MessageFlags.Ephemeral : undefined,
        };

        if (interaction.deferred || interaction.replied) {
          await interaction.followUp(reply).catch(() => {});
        } else {
          await interaction.reply(reply).catch(() => {});
        }
      }

      return;
    }

    // Select menu handler
    if (interaction.isStringSelectMenu()) {
      const customId = interaction.customId;

      if (customId.startsWith('futbot_pack_tier:')) {
        const command = client.commands.get('ssp');
        if (!command?.handleSelect) return;
        try {
          await command.handleSelect(interaction);
        } catch (error) {
          console.error('Error handling FutBot pack menu:', error);
          const reply = { content: 'Could not load that pack.' };
          if (interaction.deferred || interaction.replied) await interaction.followUp(reply).catch(() => {});
          else await interaction.reply(reply).catch(() => {});
        }
        return;
      }

      // Division command menu
      if (customId === 'select_division') {
        const command = client.commands.get('division');

        if (!command?.handleSelect) return;

        try {
          await command.handleSelect(interaction, client);
        } catch (error) {
          console.error('Error handling division select:', error);

          const reply = {
            content: 'An error occurred while loading the division.',
            flags: require('discord.js').MessageFlags.Ephemeral,
          };

          if (interaction.deferred || interaction.replied) {
            await interaction.followUp(reply).catch(() => {});
          } else {
            await interaction.reply(reply).catch(() => {});
          }
        }

        return;
      }

      // Teaminfo division and team menus
      if (
        customId.startsWith('teaminfo-division-') ||
        customId.startsWith('teaminfo-team-')
      ) {
        const command = client.commands.get('teaminfo');

        if (!command?.handleSelect) {
          if (!interaction.replied && !interaction.deferred) {
            await interaction.reply({
              content: 'The team information handler could not be found.',
              flags: require('discord.js').MessageFlags.Ephemeral,
            }).catch(() => {});
          }

          return;
        }

        try {
          await command.handleSelect(interaction, client);
        } catch (error) {
          console.error('Error handling teaminfo select:', error);

          const reply = {
            content: 'An error occurred while loading team information.',
            flags: require('discord.js').MessageFlags.Ephemeral,
          };

          if (interaction.deferred || interaction.replied) {
            await interaction.followUp(reply).catch(() => {});
          } else {
            await interaction.reply(reply).catch(() => {});
          }
        }

        return;
      }
    }
  },
};
