const pickupManager = require('../utils/pickupManager');

module.exports = {
  name: 'messageCreate',
  async execute(message) {
    try {
      await pickupManager.handleMessage(message);
    } catch (error) {
      console.error('Pickup message handler failed:', error);
    }
  },
};
