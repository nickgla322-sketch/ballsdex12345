module.exports = {
  name: 'threadDelete',

  async execute(thread, client) {
    try {
      await require('../utils/pickupManager').handleThreadDelete(thread, client);
    } catch (error) {
      console.error('[Pickup] Failed to reset queue after scrim thread deletion:', error);
    }
  },
};
