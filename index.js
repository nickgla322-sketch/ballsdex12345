// Railway redeploy trigger: latest bot updates.
require('dotenv').config();
const { Client, Collection, GatewayIntentBits, REST, Routes } = require('discord.js');
const fs = require('fs');
const path = require('path');
const { keepAlive } = require('./keep_alive');
const connectMongo = require('./utils/mongo');

keepAlive();

(async () => {
  console.log("⏳ Connecting to MongoDB...");
  await connectMongo(); // ⭐ CONNECT FIRST - BEFORE ANY MODELS LOAD
  console.log("✅ MongoDB Connected");

  // ⭐ CLIENT SETUP
  const client = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMembers,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent
    ]
  });

  client.commands = new Collection();
  const commandsData = [];

  // ⭐ LOAD COMMANDS (models load AFTER Mongo is ready)
  function loadCommands(dir) {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        loadCommands(fullPath);
      } else if (entry.name.endsWith('.js')) {
        // These handlers are exposed only as subcommands of /mod.
        if (['purge.js', 'viewpoints.js', 'editpoints.js', 'viewwarn.js', 'warn.js', 'slowmode.js', 'untimeout.js', 'history.js', 'stats.js', 'cases.js', 'lock.js', 'unlock.js', 'hire.js', 'fire.js'].includes(entry.name)) {
          continue;
        }
        const command = require(fullPath);
        if (command.data && command.execute) {
          client.commands.set(command.data.name, command);
          commandsData.push(command.data.toJSON());
        }
      }
    }
  }

  loadCommands(path.join(__dirname, 'commands'));

  // ⭐ LOAD EVENTS
  const eventsDir = path.join(__dirname, 'events');
  for (const file of fs.readdirSync(eventsDir).filter(f => f.endsWith('.js'))) {
    const event = require(path.join(eventsDir, file));
    if (event.once) {
      client.once(event.name, (...args) => event.execute(...args, client));
    } else {
      client.on(event.name, (...args) => event.execute(...args, client));
    }
  }

  // ⭐ READY EVENT
  client.once('clientReady', async () => {
    console.log(`🤖 Logged in as ${client.user.tag}`);

    try {
      await require('./utils/deletedMessageLogger').backfillChannel(client);
      console.log('✅ Deleted-message history is ready.');
    } catch (error) {
      console.error('❌ Failed to backfill deleted-message history:', error);
    }

    try {
      await require('./utils/pickupManager').initialize(client);
      console.log('✅ Automatic pickup queue initialized.');
    } catch (error) {
      console.error('❌ Failed to initialize pickup queue:', error);
    }

    const rest = new REST({ version: '10' }).setToken(process.env.TOKEN);

    try {
      console.log('🌍 Registering slash commands globally...');
      await rest.put(
        Routes.applicationCommands(client.user.id),
        { body: commandsData }
      );
      console.log('✅ Slash commands registered successfully.');
    } catch (err) {
      console.error('❌ Failed to register slash commands:', err);
    }
  });

  console.log("🔑 Logging in bot...");
  client.login(process.env.TOKEN);
})();

// Small redeploy trigger; no runtime behavior changed.

// Railway redeploy trigger (November 2026).
