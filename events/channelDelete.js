module.exports = {
  name: 'channelDelete',

  async execute(channel, client) {
    try {
      await require('../utils/pickupManager').handleChannelDelete(channel, client);
    } catch (error) {
      console.error('[Pickup] Failed to reset queue after scrim channel deletion:', error);
    }
  },
};
